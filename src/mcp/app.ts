import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { registerAppResource, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { CliConfig } from '../config/cli.js';
import type { VrcState } from '../state/vrc-state.js';
import { logger } from '../utils/logger.js';
import { openPanelSchema, panelQuerySchema, panelStateSchema, panelTabSchema, readPanelState } from './panel-state.js';
import { registerTool } from './tools/tool.js';

export const panelUri = 'ui://vrchat-mcp-osc/control-panel.html';
const meta = { ui: {
  csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
  prefersBorder: true,
} };
let bundledHtml: string | undefined;
let warnedMissing = false;

function readBundledHtml(): string | undefined {
  if (bundledHtml !== undefined) return bundledHtml;
  for (const path of ['./ui/control-panel.html', '../../dist/ui/control-panel.html']) {
    try { return bundledHtml = readFileSync(new URL(path, import.meta.url), 'utf8'); }
    catch { /* Try the source-tree location when running tests without bundling the server. */ }
  }
  if (!warnedMissing) logger.warn('The bundled MCP App HTML is unavailable. The OSC server will run without the panel.');
  warnedMissing = true;
}

async function readOverride(path: string): Promise<string> {
  try { return await readFile(path, 'utf8'); }
  catch { throw new Error('Could not read the configured MCP App HTML.'); }
}

export function registerMcpApp(server: McpServer, config: CliConfig, state: VrcState): void {
  const override = config.appHtml;
  const html = override === undefined ? readBundledHtml() : undefined;
  const readHtml = override !== undefined ? () => readOverride(override) : html !== undefined ? () => html : undefined;
  if (!readHtml) return;
  registerAppResource(server, 'vrchat-control-panel', panelUri, {
    title: 'VRChat control panel', mimeType: RESOURCE_MIME_TYPE, _meta: meta,
  }, async () => ({ contents: [{ uri: panelUri, mimeType: RESOURCE_MIME_TYPE, text: await readHtml(), _meta: meta }] }));

  registerTool(server, 'open_vrchat_panel', {
    title: 'Open VRChat control panel',
    description: 'Open the VRChat control panel for avatar, camera, chatbox, or OSC status.',
    inputSchema: z.object({ tab: panelTabSchema.optional() }),
    outputSchema: openPanelSchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: panelUri } },
  }, ({ tab }) => ({
    ...readPanelState(state, config, panelQuerySchema.parse({ includeCamera: true, includeLocalAvatars: true })),
    tab: tab ?? 'avatar',
  }),
  ({ tab, status, avatar }) => `VRChat control panel (${tab} tab). OSCQuery ${status.oscqueryConnected ? 'connected' : 'disconnected'}. ` +
    `Avatar: ${avatar.name ?? 'unknown'}. Known parameters: ${avatar.parameterCount}.`);

  registerTool(server, 'ui_get_panel_state', {
    title: 'Get VRChat panel state',
    description: 'Read cached VRChat panel state with optional parameter filters and local profile loading.',
    inputSchema: panelQuerySchema,
    outputSchema: panelStateSchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ['app'] } },
  }, async query => {
    if (query.reloadLocalAvatars) {
      try { await state.reloadLocalAvatars(); }
      catch { throw new Error('Could not reload local avatars.'); }
    }
    return readPanelState(state, config, query);
  });
}
