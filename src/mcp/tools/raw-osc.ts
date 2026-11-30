import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { OscSender } from '../../state/vrc-state.js';
import { floatSchema, oscStringSchema, registerTool } from './tool.js';

const oscArg = z.discriminatedUnion('type', [
  z.object({ type: z.literal('i'), value: z.int32() }),
  z.object({ type: z.literal('f'), value: floatSchema }),
  z.object({ type: z.literal('s'), value: oscStringSchema }),
  z.object({ type: z.literal('b'), value: z.base64().describe('Base64-encoded OSC blob') }),
  z.object({ type: z.literal('T') }),
  z.object({ type: z.literal('F') }),
]);

export function registerRawOscTools(server: McpServer, send: OscSender, prefixes: readonly string[]): void {
  registerTool(server, 'send_osc_message', {
    title: 'Send raw OSC message',
    description: 'Send one OSC message with explicit type tags to an allowed VRChat address.',
    inputSchema: z.object({ address: oscStringSchema.regex(/^\/[^\s*?{},[\]]+$/u), args: z.array(oscArg).default([]) }),
    outputSchema: z.object({ address: z.string(), bytes: z.number() }),
    annotations: { openWorldHint: true },
  }, async ({ address, args }) => {
    if (!prefixes.some(prefix => address.startsWith(prefix))) throw new Error('The OSC address is outside the permitted prefixes.');
    const bytes = await send(address, args.map(arg => arg.type === 'b' ? { type: 'b', value: Buffer.from(arg.value, 'base64') } : arg));
    return { address, bytes };
  });
}
