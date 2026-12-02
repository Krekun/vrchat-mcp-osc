import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { avatarIdSchema } from '../../config/cli.js';
import type { VrcState } from '../../state/vrc-state.js';
import { deliveryStatusSchema, oscStringSchema, oscValueSchema, parameterTypeSchema, progress, registerTool } from './tool.js';

const parameterSchema = z.object({
  name: z.string(), address: z.string(), type: parameterTypeSchema, value: oscValueSchema,
  writable: z.boolean(), range: z.array(z.unknown()).nullable(),
});
const parameterDelivery = parameterSchema.pick({ name: true, address: true, type: true, value: true }).extend({
  bytes: z.number(), deliveryStatus: deliveryStatusSchema,
});
const parameterUpdate = z.object({
  name: oscStringSchema.min(1).regex(/^[^\s*?{},[\]]+$/u), value: z.union([z.string(), z.number(), z.boolean()]),
});
const pageLimit = z.number().int().positive().default(50);
const timeout = z.number().int().max(2147483647).describe('Timeout in milliseconds');
const searchText = z.string().optional();
const emotes = '0: clear, 1: Wave, 2: Clap, 3: Point, 4: Cheer, 5: Dance, 6: Backflip, 7: Sadness, 8: Die.';
export const currentAvatarSchema = z.object({ id: z.string().nullable(), name: z.string().nullable(),
  source: z.enum(['oscquery', 'osc-event', 'local-config', 'unknown']),
  fullFaceTracking: z.boolean().nullable().describe('Whether the avatar supports native face tracking (/avatar/avatarfullfacetracking); null when unknown'),
  parameterCount: z.number() });

export function registerAvatarTools(server: McpServer, state: VrcState): void {
  registerTool(server, 'get_current_avatar', {
    title: 'Get current avatar',
    description: 'Show the current avatar ID, name, data source, native face tracking support and known parameter count.',
    inputSchema: z.object({}),
    outputSchema: currentAvatarSchema,
    annotations: { readOnlyHint: true },
  }, () => state.getCurrentAvatar());

  registerTool(server, 'list_avatar_parameters', {
    title: 'List avatar parameters',
    description: 'List current avatar parameters with their OSC addresses, values, types, ranges and write access.',
    inputSchema: z.object({ search: searchText, writableOnly: z.boolean().default(false),
      limit: pageLimit, offset: z.number().int().nonnegative().default(0) }),
    outputSchema: z.object({ parameters: z.array(parameterSchema), total: z.number(), limit: z.number(), offset: z.number() }),
    annotations: { readOnlyHint: true },
  }, ({ search, writableOnly, limit, offset }) => {
    const text = search?.toLowerCase() ?? '';
    const parameters = state.listParameters().filter(parameter =>
      (!writableOnly || parameter.writable) && parameter.name.toLowerCase().includes(text));
    return { parameters: parameters.slice(offset, offset + limit), total: parameters.length, limit, offset };
  });

  registerTool(server, 'set_avatar_parameters', {
    title: 'Set avatar parameters',
    description: 'Set one or more Bool, Int or Float parameters. Optionally wait for matching OSC echoes.',
    inputSchema: z.object({ parameters: z.array(parameterUpdate).min(1).max(100),
      confirmTimeoutMs: timeout.nonnegative().max(30_000).default(0),
      expectedAvatarGeneration: z.number().int().nonnegative().optional() }),
    outputSchema: z.object({ results: z.array(parameterDelivery) }),
    annotations: { idempotentHint: true },
  }, async ({ parameters, confirmTimeoutMs, expectedAvatarGeneration }, { mcpReq }) => {
    const previousWrites = new Map<string, ReturnType<VrcState['setAvatarParameter']>>();
    // Unrelated parameters can be sent together. Repeated writes to one parameter keep their echo windows separate.
    const writes = parameters.map(({ name, value }) => {
      const send = async () => {
        if (expectedAvatarGeneration !== undefined && expectedAvatarGeneration !== state.getAvatarGeneration()) {
          throw new Error('The active avatar changed before the update was sent. Refresh and try again.');
        }
        return state.setAvatarParameter(name, value, confirmTimeoutMs, mcpReq.signal);
      };
      const write = previousWrites.get(name)?.then(send) ?? send();
      previousWrites.set(name, write);
      return write;
    });
    const results = (await Promise.allSettled(writes)).map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    return { results };
  });

  registerTool(server, 'set_avatar_emote', {
    title: 'Set avatar emote',
    description: `Set the SDK default VRCEmote parameter. ${emotes}`,
    inputSchema: z.object({ emote: z.number().int().min(0).max(8).describe(emotes) }),
    outputSchema: parameterDelivery.extend({ emote: z.number() }),
    annotations: { idempotentHint: true },
  }, async ({ emote }, { mcpReq }) => ({ ...await state.setAvatarParameter('VRCEmote', emote, 0, mcpReq.signal), emote }));

  registerTool(server, 'list_local_avatars', {
    title: 'List local avatars',
    description: 'List avatars from the selected local VRChat profile, optionally filtered by name or ID.',
    inputSchema: z.object({ search: searchText, limit: pageLimit }),
    outputSchema: z.object({ activeUserId: z.string().nullable(), total: z.number(),
      avatars: z.array(z.object({ id: z.string(), name: z.string(), parameterCount: z.number() })) }),
    annotations: { readOnlyHint: true },
  }, async ({ search, limit }) => {
    await state.reloadLocalAvatars();
    const text = search?.toLowerCase() ?? '';
    const avatars = state.listLocalAvatars().filter(item => item.name.toLowerCase().includes(text) || item.id.toLowerCase().includes(text));
    return { activeUserId: state.getStatus().activeUserId, total: avatars.length,
      avatars: avatars.slice(0, limit).map(({ id, name, parameters }) => ({ id, name, parameterCount: parameters.length })) };
  });

  registerTool(server, 'change_avatar', {
    title: 'Change avatar',
    description: 'Send an avatar change request and wait until VRChat actually starts loading the avatar. ' +
      'Fails if VRChat only echoes the ID without loading it, which happens for invalid or unavailable avatar IDs.',
    inputSchema: z.object({ avatarId: avatarIdSchema, timeoutMs: timeout.positive().max(60_000).default(5000) }),
    outputSchema: z.object({ avatarId: avatarIdSchema, bytes: z.number(), deliveryStatus: deliveryStatusSchema }),
    annotations: { destructiveHint: false },
  }, async ({ avatarId, timeoutMs }, context) => {
    await progress(context, 0, 1, 'Requesting avatar change');
    const cancel = new AbortController();
    const signal = AbortSignal.any([context.mcpReq.signal, cancel.signal]);
    signal.throwIfAborted();
    const deadline = Date.now() + timeoutMs;
    const before = state.getCurrentAvatar().id === avatarId ? undefined : state.captureAvatarTree();
    const changed = state.waitForAvatarChange(avatarId, timeoutMs, signal);
    try {
      const bytes = await state.sendOsc('/avatar/change', [{ type: 's', value: avatarId }]);
      if (!await changed) throw new Error('Timed out waiting for VRChat to confirm the avatar change.');
      await progress(context, 0.5, 1, 'Waiting for the avatar to load');
      if (before && !await state.waitForAvatarLoad(avatarId, before, Math.max(0, deadline - Date.now()), signal)) {
        void state.refreshAvatar();
        throw new Error('VRChat acknowledged the avatar ID but did not load it. ' +
          'The ID may be invalid, private, or not accessible to this account.');
      }
      await progress(context, 1, 1, 'Avatar change confirmed');
      return { avatarId, bytes, deliveryStatus: 'confirmed' as const };
    } finally {
      cancel.abort();
    }
  });
}
