import { readFileSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { parseCliArgs } from '../../src/config/cli.js';
import { panelUri } from '../../src/mcp/app.js';
import { panelStateSchema } from '../../src/mcp/panel-state.js';
import { VrchatMcpServer } from '../../src/mcp/server.js';
import { avatarTree } from '../helpers/fake-vrchat.js';
import { call, connectInMemory, createRuntime, fakeVrchat, tempDirectory, writeAvatar } from '../helpers/fixtures.js';

const mock = vi.hoisted(() => ({ missingBundle: false }));
vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, readFileSync: (...args: Parameters<typeof original.readFileSync>) => {
    if (mock.missingBundle && String(args[0]).endsWith('/ui/control-panel.html')) throw new Error('Missing panel HTML');
    return original.readFileSync(...args);
  } };
});

const mimeType = 'text/html;profile=mcp-app';
const meta = { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }, prefersBorder: true } };

it('provides one bundled HTML document with the MCP Apps MIME type and CSP', async () => {
  const client = await connectInMemory(createRuntime('--no-local-config'));
  expect((await client.listResources()).resources).toContainEqual(expect.objectContaining({ uri: panelUri, mimeType, _meta: meta }));
  const text = readFileSync(new URL('../../dist/ui/control-panel.html', import.meta.url), 'utf8');
  expect(await client.readResource({ uri: panelUri })).toMatchObject({ contents: [{ uri: panelUri, mimeType, _meta: meta, text }] });
});

it('opens the default or requested tab and provides a text summary to an ordinary MCP client', async () => {
  const runtime = createRuntime('--no-local-config');
  runtime.state.receive({ address: '/avatar/name', args: [{ type: 's', value: 'Moon fox' }] });
  const client = await connectInMemory(runtime);
  const initial = await client.callTool({ name: 'open_vrchat_panel', arguments: {} });
  expect(initial).toMatchObject({
    structuredContent: { schemaVersion: 1, tab: 'avatar', fetchedAt: expect.any(String), avatarGeneration: 0,
      status: { oscqueryConnected: false, hasLocalProfile: false }, avatar: { name: 'Moon fox', parameterCount: 0 } },
    content: [{ type: 'text', text: expect.stringMatching(/avatar tab.+OSCQuery disconnected.+Moon fox.+Known parameters: 0/) }],
  });
  expect(await client.callTool({ name: 'open_vrchat_panel', arguments: { tab: 'camera' } })).toMatchObject({
    structuredContent: { tab: 'camera' },
  });
});

it('filters, sorts and slices cached parameters and only reloads local avatars when requested', async () => {
  const root = await tempDirectory();
  await writeAvatar(root, 'usr_selected', 'avtr_current', 'Local avatar', { parameters: [
    { name: 'BetaLocal', input: { address: '/avatar/parameters/BetaLocal', type: 'Bool' } },
    { name: 'BetaOutput', output: { address: '/avatar/parameters/BetaOutput', type: 'Bool' } },
  ] });
  const fake = await fakeVrchat(avatarTree('avtr_current', 'Current', {
    BetaQuery: { TYPE: 'f', VALUE: [0.5], ACCESS: 2, RANGE: [{ MIN: 0, MAX: 1 }] },
    BetaReadOnly: { TYPE: 'i', VALUE: [9], ACCESS: 1 },
    Alpha: { TYPE: 'i', VALUE: [7], ACCESS: 3 },
  }));
  const runtime = createRuntime('--osc-config-dir', root);
  await runtime.state.setOscQueryPeer(fake.peer);
  runtime.state.receive({ address: '/avatar/parameters/BetaLive', args: [{ type: 'i', value: 2 }] });
  for (let value = 0; value < 60; value++) runtime.state.receive({ address: '/input/Test', args: [{ type: 'i', value }] });
  const queries = [...fake.queryRequests];
  const refresh = vi.spyOn(runtime.state, 'refreshAvatar');
  const reload = vi.spyOn(runtime.state, 'reloadLocalAvatars');
  const send = vi.spyOn(runtime.state, 'sendOsc');
  const discovery = vi.spyOn(runtime, 'refreshDiscovery');
  const client = await connectInMemory(runtime);
  const result = panelStateSchema.parse(await call(client, 'ui_get_panel_state', {
    search: 'bEtA', writableOnly: true, offset: 1, limit: 2, includeCamera: true, includeLocalAvatars: true, includeRecentOsc: true,
  }));
  expect(result).toMatchObject({ total: 3, limit: 2, offset: 1, avatarGeneration: 1,
    parameters: [
      { name: 'BetaLocal', type: 'Bool', writable: true, writableConfirmed: true, range: null },
      { name: 'BetaQuery', type: 'Float', writable: true, writableConfirmed: true, range: [{ MIN: 0, MAX: 1 }] },
    ],
    camera: { '/usercamera/Mode': 1 }, localAvatars: [{ id: 'avtr_current', name: 'Local avatar', parameterCount: 2 }],
  });
  expect(result.recentOsc).toHaveLength(50);
  expect(result.recentOsc).toMatchObject(Array.from({ length: 50 }, (_, index) => ({ address: '/input/Test', value: 59 - index })));
  const defaults = await call(client, 'ui_get_panel_state');
  expect(defaults).toMatchObject({ parameters: [
    { name: 'Alpha' }, { name: 'BetaLive', writable: true, writableConfirmed: false },
    { name: 'BetaLocal' }, { name: 'BetaOutput', writable: false, writableConfirmed: false },
    { name: 'BetaQuery' }, { name: 'BetaReadOnly', writable: false, writableConfirmed: false },
  ] });
  for (const key of ['camera', 'cameraRanges', 'localAvatars', 'recentOsc']) expect(defaults).not.toHaveProperty(key);
  expect(reload).not.toHaveBeenCalled();
  await writeAvatar(root, 'usr_selected', 'avtr_second', 'Second');
  expect(await call(client, 'ui_get_panel_state', { includeLocalAvatars: true, reloadLocalAvatars: true }))
    .toMatchObject({ localAvatars: [{ id: 'avtr_current' }, { id: 'avtr_second' }] });
  expect(reload).toHaveBeenCalledTimes(1);
  for (const spy of [refresh, discovery, send]) expect(spy).not.toHaveBeenCalled();
  expect(fake.queryRequests).toEqual(queries);
  expect(fake.received).toEqual([]);
});

it('rejects a stale generation without sending UDP after a same-avatar reload', async () => {
  const fake = await fakeVrchat();
  const runtime = createRuntime('--no-local-config', '--osc-send-port', String(fake.port));
  await runtime.start();
  const client = await connectInMemory(runtime);
  const message = { address: '/avatar/change', args: [{ type: 's', value: 'avtr_initial' }] } as const;
  runtime.state.receive({ ...message, args: [...message.args] });
  const { avatarGeneration } = panelStateSchema.parse(await call(client, 'ui_get_panel_state'));
  runtime.state.receive({ ...message, args: [...message.args] });
  const send = vi.spyOn(runtime.state, 'sendOsc');
  const parameters = [{ name: 'Toggle', value: true }];
  expect(await client.callTool({ name: 'set_avatar_parameters', arguments: { parameters, expectedAvatarGeneration: avatarGeneration } }))
    .toMatchObject({ isError: true, structuredContent: { error: expect.stringMatching(/active avatar changed.+Refresh and try again/) } });
  expect(send).not.toHaveBeenCalled();
  expect(fake.received).toEqual([]);
  expect(runtime.state.getAvatarGeneration()).toBe(2);
  await call(client, 'set_avatar_parameters', { parameters, expectedAvatarGeneration: 2 });
  await expect.poll(() => fake.received.length).toBe(1);
});

it('re-reads the environment override on every request and hides its path from read errors', async () => {
  const override = join(await tempDirectory(), 'override.html');
  const runtime = new VrchatMcpServer(parseCliArgs(['--no-local-config'], { VRCHAT_MCP_APP_HTML: override }));
  onTestFinished(() => runtime.shutdown());
  await writeFile(override, '<html>First</html>');
  const client = await connectInMemory(runtime);
  expect(await client.readResource({ uri: panelUri })).toMatchObject({ contents: [{ text: '<html>First</html>' }] });
  await writeFile(override, '<html>Updated</html>');
  expect(await client.readResource({ uri: panelUri })).toMatchObject({ contents: [{ text: '<html>Updated</html>' }] });
  await unlink(override);
  const error: unknown = await client.readResource({ uri: panelUri }).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain('Could not read the configured MCP App HTML');
  expect((error as Error).message).not.toContain(override);
});

it('warns and keeps the original contract when the bundled HTML is missing', async () => {
  vi.resetModules();
  mock.missingBundle = true;
  onTestFinished(() => { mock.missingBundle = false; });
  const { VrchatMcpServer: FreshServer } = await import('../../src/mcp/server.js');
  const { logger: freshLogger } = await import('../../src/utils/logger.js');
  const warn = vi.spyOn(freshLogger, 'warn').mockImplementation(() => {});
  onTestFinished(() => { warn.mockRestore(); });
  const runtime = new FreshServer(parseCliArgs(['--no-local-config'], {}));
  onTestFinished(() => runtime.shutdown());
  const client = await connectInMemory(runtime);
  expect((await client.listTools()).tools).toHaveLength(17);
  expect((await client.listResources()).resources).toHaveLength(5);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/bundled MCP App HTML is unavailable/));
});

it('reports chatboxDraftByDefault in open_vrchat_panel and ui_get_panel_state', async () => {
  const defaultClient = await connectInMemory(createRuntime('--no-local-config'));
  expect(await defaultClient.callTool({ name: 'open_vrchat_panel', arguments: {} })).toMatchObject({
    structuredContent: { status: { chatboxDraftByDefault: false } },
  });
  expect(panelStateSchema.parse(await call(defaultClient, 'ui_get_panel_state'))).toMatchObject({
    status: { chatboxDraftByDefault: false },
  });

  const draftClient = await connectInMemory(createRuntime('--no-local-config', '--chatbox-draft-by-default'));
  expect(await draftClient.callTool({ name: 'open_vrchat_panel', arguments: {} })).toMatchObject({
    structuredContent: { status: { chatboxDraftByDefault: true } },
  });
  expect(panelStateSchema.parse(await call(draftClient, 'ui_get_panel_state'))).toMatchObject({
    status: { chatboxDraftByDefault: true },
  });
});

it('propagates sanitized cameraRanges when includeCamera is true and clears them on peer disconnect or change', async () => {
  const treeA = {
    FULL_PATH: '/',
    CONTENTS: {
      avatar: { CONTENTS: { change: { TYPE: 's', VALUE: ['avtr_initial'], ACCESS: 3 }, parameters: { CONTENTS: {} } } },
      usercamera: { CONTENTS: {
        Zoom: { TYPE: 'f', VALUE: [45], ACCESS: 3, RANGE: [{ MIN: 20, MAX: 150 }] },
        Exposure: { TYPE: 'f', VALUE: [0], ACCESS: 3, RANGE: [{ MIN: -10, MAX: 4, EXTRA: 'drop', VALS: ['C:\\Users\\Private\\file.txt', 'ok'] }] },
        FocalDistance: { TYPE: 'f', VALUE: [1.5], ACCESS: 3 },
        usr_private_camera: { TYPE: 'f', VALUE: [1], ACCESS: 3, RANGE: [{ MIN: 0, MAX: 1 }] },
      } },
    },
  };
  const treeB = {
    FULL_PATH: '/',
    CONTENTS: {
      avatar: { CONTENTS: { change: { TYPE: 's', VALUE: ['avtr_initial'], ACCESS: 3 }, parameters: { CONTENTS: {} } } },
      usercamera: { CONTENTS: {
        FlySpeed: { TYPE: 'f', VALUE: [3], ACCESS: 3, RANGE: [{ MIN: 0.1, MAX: 15 }] },
      } },
    },
  };
  const fakeA = await fakeVrchat();
  fakeA.setTree(treeA);
  const fakeB = await fakeVrchat();
  fakeB.setTree(treeB);
  const runtime = createRuntime('--no-local-config');
  await runtime.state.setOscQueryPeer(fakeA.peer);
  const client = await connectInMemory(runtime);

  const withoutCamera = panelStateSchema.parse(await call(client, 'ui_get_panel_state'));
  expect(withoutCamera.cameraRanges).toBeUndefined();

  const withCamera = panelStateSchema.parse(await call(client, 'ui_get_panel_state', { includeCamera: true }));
  expect(withCamera.cameraRanges).toEqual({
    '/usercamera/Zoom': [{ MIN: 20, MAX: 150 }],
    '/usercamera/Exposure': [{ MIN: -10, MAX: 4, VALS: [null, 'ok'] }],
    '/usercamera/FocalDistance': null,
  });
  expect(withCamera.cameraRanges).not.toHaveProperty('/usercamera/usr_private_camera');

  expect(await client.callTool({ name: 'open_vrchat_panel', arguments: { tab: 'camera' } })).toMatchObject({
    structuredContent: {
      cameraRanges: {
        '/usercamera/Zoom': [{ MIN: 20, MAX: 150 }],
      },
    },
  });

  // Same-peer refresh must drop cameraRanges removed from the OSCQuery tree.
  fakeA.setTree({
    FULL_PATH: '/',
    CONTENTS: {
      avatar: { CONTENTS: { change: { TYPE: 's', VALUE: ['avtr_initial'], ACCESS: 3 }, parameters: { CONTENTS: {} } } },
      usercamera: { CONTENTS: {
        Zoom: { TYPE: 'f', VALUE: [45], ACCESS: 3, RANGE: [{ MIN: 30, MAX: 120 }] },
      } },
    },
  });
  await runtime.state.refreshAvatar();
  const afterSamePeerRefresh = panelStateSchema.parse(await call(client, 'ui_get_panel_state', { includeCamera: true }));
  expect(afterSamePeerRefresh.cameraRanges).toEqual({
    '/usercamera/Zoom': [{ MIN: 30, MAX: 120 }],
  });

  await runtime.state.setOscQueryPeer(fakeB.peer);
  const afterPeerChange = panelStateSchema.parse(await call(client, 'ui_get_panel_state', { includeCamera: true }));
  expect(afterPeerChange.cameraRanges).toEqual({
    '/usercamera/FlySpeed': [{ MIN: 0.1, MAX: 15 }],
  });

  await runtime.state.setOscQueryPeer(null);
  const afterDisconnect = panelStateSchema.parse(await call(client, 'ui_get_panel_state', { includeCamera: true }));
  expect(afterDisconnect.cameraRanges).toEqual({});
});
