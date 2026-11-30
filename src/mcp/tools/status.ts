import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { VrcState } from '../../state/vrc-state.js';
import { registerTool } from './tool.js';

export function registerStatusTools(server: McpServer, state: VrcState): void {
  registerTool(server, 'get_connection_status', {
    title: 'Get VRChat connection status',
    description: 'Report the OSC endpoints, active local profile and last OSC message timestamp.',
    inputSchema: z.object({}),
    outputSchema: z.object({
      oscqueryConnected: z.boolean(), oscqueryBaseUrl: z.string().nullable(), vrcOscHost: z.string(), vrcOscPort: z.number(),
      listenHost: z.string(), listenPort: z.number().nullable(), oscqueryHttpPort: z.number().nullable(),
      activeUserId: z.string().nullable(), lastReceivedAt: z.string().nullable(),
    }),
    annotations: { readOnlyHint: true },
  }, () => state.getStatus());
}
