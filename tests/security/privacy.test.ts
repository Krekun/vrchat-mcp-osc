import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ResourceNotFoundError } from '@modelcontextprotocol/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { panelUri } from '../../src/mcp/app.js';
import { panelStateSchema } from '../../src/mcp/panel-state.js';
import { startHttpTransport } from '../../src/mcp/transports.js';
import { logger } from '../../src/utils/logger.js';
import { call, connectInMemory, createRuntime, fakeVrchat, readJson, tempDirectory, testConfig, writeAvatar } from '../helpers/fixtures.js';

it('packages self-contained panel HTML and redacts private values from both App tools', async () => {
  const root = await tempDirectory();
  const profile = 'usr_panel_private';
  const token = 'fixture-panel-bearer-token';
  const message = 'fixture panel chat body';
  const localPath = 'C:\\Users\\Private\\dolly.xml';
  const htmlPath = join(root, 'override.html');
  const fake = await fakeVrchat();
  await writeAvatar(root, profile, 'avtr_initial', `Private ${profile}`);
  const runtime = createRuntime('--osc-config-dir', root, '--http-token', token, '--app-html', htmlPath);
  await runtime.state.setOscQueryPeer(fake.peer);
  for (const [address, value] of [
    ['/avatar/parameters/Token', token], ['/avatar/parameters/PrivatePath', localPath],
    ['/usercamera/Endpoint', fake.peer.baseUrl], ['/dolly/RecentExport', htmlPath], ['/chatbox/input', message],
  ] as const) runtime.state.receive({ address, args: [{ type: 's', value }] });
  const client = await connectInMemory(runtime);
  const open = await client.callTool({ name: 'open_vrchat_panel', arguments: {} });
  expect(open.structuredContent).toMatchObject({ status: { hasLocalProfile: true }, avatar: { name: 'Initial avatar' } });
  const state = panelStateSchema.parse(await call(client, 'ui_get_panel_state', {
    includeCamera: true, includeLocalAvatars: true, includeRecentOsc: true,
  }));
  expect(state).toMatchObject({
    status: { hasLocalProfile: true },
    camera: { '/usercamera/Endpoint': null, '/dolly/RecentExport': null },
    localAvatars: [{ id: 'avtr_initial', name: '[redacted]' }],
    parameters: [{ name: 'PrivatePath', value: null }, { name: 'Token', value: null }],
  });
  expect(state.recentOsc).toContainEqual(expect.objectContaining({ address: '/chatbox/input', value: null }));
  const bundled = await connectInMemory(createRuntime('--no-local-config'));
  const { contents: [resource] } = await bundled.readResource({ uri: panelUri });
  if (!resource || !('text' in resource)) throw new Error('Expected packaged panel HTML');
  const html = resource.text;
  expect(Buffer.byteLength(html)).toBeLessThan(1024 * 1024);
  expect(html).toMatch(/<script\b[^>]*type="module"/i);
  expect(html).not.toMatch(/<script\b[^>]*\bsrc\s*=|<link\b[^>]*\bhref\s*=\s*["'](?:https?:)?\/\//i);
  expect(html).not.toMatch(/usr_[a-z0-9_-]+|Bearer\s+[a-z0-9._~-]+|[a-z]:\\Users\\|\/(?:home|Users)\/[^\s/]+\//i);
  for (const secret of [profile, token, message, localPath, htmlPath, fake.peer.baseUrl]) {
    expect(html).not.toContain(secret);
    const response = JSON.stringify({ open, state });
    expect(response).not.toContain(secret);
    expect(response).not.toContain(JSON.stringify(secret).slice(1, -1));
  }
  for (const field of ['activeUserId', 'oscqueryBaseUrl', 'listenHost', 'vrcOscHost']) expect(JSON.stringify({ open, state })).not.toContain(field);
});

it('exposes avatars from only the selected profile through tools and resources', async () => {
  const root = await tempDirectory();
  await writeAvatar(root, 'usr_previous', 'avtr_previous', 'Previous private name', { mtime: new Date('2025-01-01') });
  await writeAvatar(root, 'usr_current', 'avtr_current', 'Current avatar', { mtime: new Date('2025-02-01') });
  const client = await connectInMemory(createRuntime('--osc-config-dir', root));
  expect(await call(client, 'list_local_avatars')).toEqual({
    activeUserId: 'usr_current', avatars: [{ id: 'avtr_current', name: 'Current avatar', parameterCount: 0 }], total: 1,
  });
  expect(await readJson(client, 'vrchat://status')).toMatchObject({ activeUserId: 'usr_current' });
  expect(await readJson(client, 'vrchat://avatars/avtr_current')).toMatchObject({ name: 'Current avatar' });
  await expect(client.readResource({ uri: 'vrchat://avatars/avtr_previous' })).rejects.toBeInstanceOf(ResourceNotFoundError);
});

it('starts without sending chat and keeps chat text and Bearer tokens out of logs', async () => {
  const fake = await fakeVrchat();
  const path = join(await tempDirectory(), 'server.log');
  const token = 'fixture-private-bearer-AAA';
  const text = 'fixture private chat body 🙂';
  const config = testConfig('--transport', 'http', '--http-token', token, '--debug', '--log-file', path);
  logger.configure(config);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  onTestFinished(async () => {
    await logger.close();
    logger.configure(testConfig());
    stderr.mockRestore();
    stdout.mockRestore();
  });

  const runtime = createRuntime('--no-local-config', '--osc-send-port', String(fake.port));
  const client = await connectInMemory(runtime);
  const http = await startHttpTransport(config, () => runtime.createMcpServer());
  onTestFinished(() => http.close());
  await runtime.start();

  // An OSC marker also gives the fixture a chance to observe any datagrams sent during start.
  await call(client, 'set_input_axis', { axis: 'Vertical', value: 0 });
  await expect.poll(() => fake.received.some(message => message.address === '/input/Vertical')).toBe(true);
  expect(fake.received.filter(message => message.address.startsWith('/chatbox/'))).toEqual([]);

  fake.setEcho(message => message.address === '/chatbox/input');
  await call(client, 'send_chatbox_message', { message: text });
  await expect.poll(() => readJson(client, 'vrchat://osc/recent')).toEqual([
    { address: '/chatbox/input', value: null, receivedAt: expect.any(String) },
  ]);
  expect(fake.received.filter(message => message.address === '/chatbox/input')).toEqual([
    expect.objectContaining({ args: [{ type: 's', value: text }, { type: 'T' }, { type: 'T' }] }),
  ]);
  const health = 'http://127.0.0.1:' + http.port + '/health';
  const authorized = await fetch(health, { headers: { Authorization: 'Bearer ' + token } });
  expect(await authorized.json()).toEqual({ status: 'ok' });
  const denied = await fetch(health, { headers: { Authorization: 'Bearer fixture-invalid-bearer' } });
  expect(denied.status).toBe(401);
  await denied.json();

  logger.debug('Privacy fixture', { chat: text, authorization: 'Bearer ' + token });
  await logger.close();

  const file = await readFile(path, 'utf8');
  const stderrText = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
  expect(stdout).not.toHaveBeenCalled();
  expect(file).toEqual(stderrText);
  expect(file).toContain('VRChat OSC is listening');
  expect(file).toContain('"chat":"[redacted]","authorization":"[redacted]"');
  for (const secret of [text, token, 'fixture-invalid-bearer']) expect(file).not.toContain(secret);
});
