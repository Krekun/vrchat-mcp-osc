import { ResourceNotFoundError, ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';
import type { VrcState } from '../state/vrc-state.js';

const mimeType = 'application/json';
const jsonResource = (uri: URL, value: unknown) => ({ contents: [{ uri: uri.href, mimeType, text: JSON.stringify(value) }] });

function resourceSegment(value: string | string[] | undefined): string | undefined {
  if (typeof value !== 'string') return;
  try { return decodeURIComponent(value); }
  catch { return undefined; }
}

export function registerResources(server: McpServer, state: VrcState): void {
  const resources = [
    ['connection-status', 'vrchat://status', 'VRChat OSC connection status', () => state.getStatus()],
    ['current-avatar', 'vrchat://avatar/current', 'Current avatar', () => state.getCurrentAvatar()],
    ['avatar-parameters', 'vrchat://avatar/parameters', 'Current avatar parameters', () => state.listParameters()],
    ['camera-state', 'vrchat://camera/state', 'Latest camera and dolly state', () => Object.fromEntries(state.cameraState)],
    ['vrsystem-tracking', 'vrchat://tracking/vrsystem', 'Latest VR system head and wrist poses',
      () => Object.fromEntries(state.vrSystemState)],
    ['recent-osc', 'vrchat://osc/recent', 'Recent received OSC messages', () => state.getRecentOsc()],
  ] as const;
  for (const [name, uri, title, read] of resources) {
    server.registerResource(name, uri, { title, mimeType }, url => jsonResource(url, read()));
  }

  server.registerResource('avatar-parameter', new ResourceTemplate('vrchat://avatar/parameters/{name}', { list: undefined }),
    { title: 'Avatar parameter by name', mimeType }, (uri, { name }) => {
      const segment = resourceSegment(name);
      const parameter = segment ? state.getParameter(segment) : undefined;
      if (!parameter) throw new ResourceNotFoundError(uri.href);
      return jsonResource(uri, parameter);
    });

  server.registerResource('local-avatar', new ResourceTemplate('vrchat://avatars/{avatarId}', { list: undefined }),
    { title: 'Local avatar by ID', mimeType }, async (uri, { avatarId }) => {
      await state.reloadLocalAvatars();
      const segment = resourceSegment(avatarId);
      const avatar = segment ? state.getLocalAvatar(segment) : undefined;
      if (!avatar) throw new ResourceNotFoundError(uri.href);
      return jsonResource(uri, avatar);
    });
}
