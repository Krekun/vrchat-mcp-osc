import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { VrcState } from '../../state/vrc-state.js';
import { currentAvatarSchema } from './avatar.js';
import { registerTool } from './tool.js';

export const connectionStatusSchema = z.object({
  oscqueryConnected: z.boolean(), oscqueryBaseUrl: z.string().nullable(), vrcOscHost: z.string(), vrcOscPort: z.number(),
  listenHost: z.string(), listenPort: z.number().nullable(), oscqueryHttpPort: z.number().nullable(),
  activeUserId: z.string().nullable(), lastReceivedAt: z.string().nullable(),
});

export function registerStatusTools(server: McpServer, state: VrcState, refreshDiscovery: () => Promise<void>): void {
  registerTool(server, 'get_connection_status', {
    title: 'Get VRChat connection status',
    description: 'Report the OSC endpoints, active local profile and last OSC message timestamp.',
    inputSchema: z.object({}),
    outputSchema: connectionStatusSchema,
    annotations: { readOnlyHint: true },
  }, () => state.getStatus());

  registerTool(server, 'refresh_oscquery', {
    title: 'Refresh OSCQuery discovery',
    description: 'Re-run OSCQuery discovery of the VRChat client and re-read its avatar, camera and VR system tree, ' +
      'then report the resulting connection status and current avatar.',
    inputSchema: z.object({}),
    outputSchema: z.object({ status: connectionStatusSchema, avatar: currentAvatarSchema }),
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async (_args, { mcpReq }) => {
    await refreshDiscovery();
    mcpReq.signal.throwIfAborted();
    await state.refreshAvatar();
    return { status: state.getStatus(), avatar: state.getCurrentAvatar() };
  });
}
