import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { OscSender } from '../../state/vrc-state.js';
import { registerTool, vectorSchema } from './tool.js';

const targetSchema = z.union([z.number().int().min(1).max(8), z.literal('head')]);

export function registerTrackingTools(server: McpServer, send: OscSender): void {
  registerTool(server, 'set_osc_tracker', {
    title: 'Set OSC tracker pose',
    description: 'Send position in meters and/or Euler rotation in degrees for a tracker or the head alignment reference.',
    inputSchema: z.object({ target: targetSchema, position: vectorSchema.optional(), rotation: vectorSchema.optional() }),
    outputSchema: z.object({ target: targetSchema, addresses: z.array(z.string()), bytes: z.number() }),
  }, async ({ target, position, rotation }, { mcpReq }) => {
    if (!position && !rotation) throw new Error('Specify a tracker position or rotation.');
    let bytes = 0;
    const addresses: string[] = [];
    for (const [endpoint, vector] of [['position', position], ['rotation', rotation]] as const) {
      if (!vector) continue;
      mcpReq.signal.throwIfAborted();
      const address = `/tracking/trackers/${target}/${endpoint}`;
      bytes += await send(address, [vector.x, vector.y, vector.z].map(value => ({ type: 'f', value })));
      addresses.push(address);
    }
    return { target, addresses, bytes };
  });
}
