import { z } from 'zod';
import type { CliConfig } from '../config/cli.js';
import type { OscValue } from '../osc/oscquery.js';
import type { VrcState } from '../state/vrc-state.js';
import { oscValueSchema, parameterTypeSchema } from './tools/tool.js';

export const panelTabSchema = z.enum(['avatar', 'camera', 'chatbox', 'status']);
export const panelSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  fetchedAt: z.string(),
  avatarGeneration: z.number().int().nonnegative(),
  status: z.object({
    oscqueryConnected: z.boolean(), vrcOscPort: z.number(), listenPort: z.number().nullable(),
    lastReceivedAt: z.string().nullable(), hasLocalProfile: z.boolean(), chatboxDraftByDefault: z.boolean(),
  }),
  avatar: z.object({
    id: z.string().nullable(), name: z.string().nullable(), parameterCount: z.number(),
    source: z.enum(['oscquery', 'osc-event', 'local-config', 'unknown']), fullFaceTracking: z.boolean().nullable(),
  }),
});
export const panelStateSchema = panelSnapshotSchema.extend({
  parameters: z.array(z.object({
    name: z.string(), address: z.string(), type: parameterTypeSchema, value: oscValueSchema,
    writable: z.boolean(), writableConfirmed: z.boolean(), range: z.array(z.unknown()).nullable(),
  })),
  total: z.number(), limit: z.number(), offset: z.number(),
  camera: z.record(z.string(), oscValueSchema).optional(),
  cameraRanges: z.record(z.string(), z.array(z.unknown()).nullable()).optional(),
  recentOsc: z.array(z.object({ address: z.string(), value: oscValueSchema, receivedAt: z.string() })).optional(),
  localAvatars: z.array(z.object({ id: z.string(), name: z.string(), parameterCount: z.number() })).optional(),
});
// The open result carries a first page of state so hosts that cannot proxy tools/call still get a usable panel.
export const openPanelSchema = panelStateSchema.extend({ tab: panelTabSchema });
export const panelQuerySchema = z.object({
  search: z.string().max(120).optional(),
  writableOnly: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
  includeCamera: z.boolean().default(false),
  includeRecentOsc: z.boolean().default(false),
  includeLocalAvatars: z.boolean().default(false),
  reloadLocalAvatars: z.boolean().default(false),
});

export type PanelTab = z.infer<typeof panelTabSchema>;
export type PanelSnapshot = z.infer<typeof panelSnapshotSchema>;
export type OpenPanel = z.infer<typeof openPanelSchema>;
export type PanelState = z.infer<typeof panelStateSchema>;
export type PanelQuery = z.input<typeof panelQuerySchema>;

function privacyFilter(config: CliConfig, status: ReturnType<VrcState['getStatus']>) {
  const secrets = [status.activeUserId, status.oscqueryBaseUrl, config.appHtml, config.oscConfigDir, config.logFile, config.httpToken]
    .filter((value): value is string => Boolean(value));
  const sensitive = (text: string) => secrets.some(secret => text.includes(secret)) ||
    /usr_[a-z0-9_-]+|\bBearer\s+\S+|\bfile:\/\/|[a-z]:[\\/]|\\\\[^\s\\]+\\/iu.test(text) ||
    /(?:^|\s)\/(?:home|users|tmp|var|etc|mnt|private|opt|root|windows|appdata)(?:\/|$)/iu.test(text);
  // OSC addresses start with a slash. Values and names have no such exception.
  const privateText = (text: string) => sensitive(text) || /(?:^|\s)\/(?!\/)[^\s/]+\/[^\s]/u.test(text);
  const scalar = (value: string | number | boolean | null) => typeof value === 'string' && privateText(value) ? null : value;
  const osc = (value: OscValue): OscValue => Array.isArray(value) ? value.map(scalar) : scalar(value);
  function rangePart(value: unknown, depth: number): unknown {
    if (depth === 0) return null;
    if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') return scalar(value);
    if (Array.isArray(value)) return value.map(item => rangePart(item, depth - 1));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).filter(([key]) => /^(MIN|MAX|VALS)$/i.test(key))
        .map(([key, item]) => [key, rangePart(item, depth - 1)]));
    }
    return null;
  }
  return { sensitive, privateText, osc, range: (range: unknown[] | null) => range?.map(item => rangePart(item, 4)) ?? null };
}

// Synchronous projection of the in-memory cache. Local profile loading is an explicit tool action.
export function readPanelState(state: VrcState, config: CliConfig): PanelSnapshot;
export function readPanelState(state: VrcState, config: CliConfig, query: z.output<typeof panelQuerySchema>): PanelState;
export function readPanelState(state: VrcState, config: CliConfig, query?: z.output<typeof panelQuerySchema>): PanelSnapshot | PanelState {
  const status = state.getStatus();
  const privacy = privacyFilter(config, status);
  const avatar = state.getCurrentAvatar();
  const snapshot: PanelSnapshot = {
    schemaVersion: 1, fetchedAt: new Date().toISOString(), avatarGeneration: state.getAvatarGeneration(),
    status: {
      oscqueryConnected: status.oscqueryConnected, vrcOscPort: status.vrcOscPort, listenPort: status.listenPort,
      lastReceivedAt: status.lastReceivedAt, hasLocalProfile: status.activeUserId !== null,
      chatboxDraftByDefault: config.chatboxDraftByDefault,
    },
    avatar: {
      ...avatar, id: avatar.id && !privacy.privateText(avatar.id) ? avatar.id : null,
      name: avatar.name && !privacy.privateText(avatar.name) ? avatar.name : null,
    },
  };
  if (!query) return snapshot;
  const { limit, offset } = query;
  const search = query.search?.toLowerCase() ?? '';
  const parameters = state.listParameters().filter(({ name, address, writable }) =>
    (!query.writableOnly || writable) && name.toLowerCase().includes(search) &&
    !privacy.privateText(name) && !privacy.sensitive(address),
  ).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return {
    ...snapshot, total: parameters.length, limit, offset,
    parameters: parameters.slice(offset, offset + limit).map(parameter => ({
      ...parameter, value: privacy.osc(parameter.value), range: privacy.range(parameter.range),
      writableConfirmed: state.isParameterWritableConfirmed(parameter.name),
    })),
    ...(query.includeCamera && {
      camera: Object.fromEntries(Array.from(state.cameraState)
        .filter(([address]) => !privacy.sensitive(address)).map(([address, value]) => [address, privacy.osc(value)])),
      cameraRanges: Object.fromEntries(Array.from(state.cameraRanges)
        .filter(([address]) => !privacy.sensitive(address)).map(([address, range]) => [address, privacy.range(range)])),
    }),
    ...(query.includeRecentOsc && { recentOsc: state.getRecentOsc().slice(-50).reverse().map(item => ({
      address: privacy.sensitive(item.address) ? '[redacted]' : item.address,
      value: privacy.osc(item.value), receivedAt: item.receivedAt,
    })) }),
    ...(query.includeLocalAvatars && { localAvatars: state.listLocalAvatars().filter(({ id }) => !privacy.privateText(id))
      .slice(0, 200).map(({ id, name, parameters }) => ({
        id, name: privacy.privateText(name) ? '[redacted]' : name, parameterCount: parameters.length,
      })) }),
  };
}
