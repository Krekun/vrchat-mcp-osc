import { EventEmitter } from 'node:events';
import { expect, it, onTestFinished, vi } from 'vitest';
import { parseCliArgs } from '../../src/config/cli.js';
import { VrchatMcpServer } from '../../src/mcp/server.js';
import { avatarTree } from '../helpers/fake-vrchat.js';
import { call, connectInMemory, fakeVrchat, readJson } from '../helpers/fixtures.js';

// Simulate only the mDNS advertisement. OSCQuery lookups and all OSC traffic use real sockets.
const discovery = vi.hoisted(() => ({ port: 0 }));
vi.mock('bonjour-service', () => ({
  default: class {
    publish() {}
    find() {
      const browser = Object.assign(new EventEmitter(), {
        services: [{ name: 'VRChat-Client-Fixture', fqdn: 'fixture._oscjson._tcp.local',
          addresses: ['127.0.0.1'], port: discovery.port }],
        update() {}, stop() {}, expire() {},
      });
      queueMicrotask(() => browser.emit('up'));
      return browser;
    }
    unpublishAll(done: () => void) { done(); }
    destroy(done: () => void) { done(); }
  },
}));

it('waits out the stale and empty OSCQuery trees that VRChat serves while an avatar loads', async () => {
  const oldParameters = { Old: { TYPE: 'f', VALUE: [0.25], ACCESS: 3 } };
  const fake = await fakeVrchat(avatarTree('avtr_old', 'Old avatar', oldParameters));
  discovery.port = Number(fake.baseUrl.port);
  const runtime = new VrchatMcpServer(parseCliArgs(['--no-local-config', '--osc-receive-port', '0'], {}));
  onTestFinished(() => runtime.shutdown());
  await runtime.start();
  await expect.poll(() => runtime.state.getCurrentAvatar()).toMatchObject({ name: 'Old avatar', parameterCount: 1 });

  const treeRequests = () => fake.queryRequests.filter(path => path === '/').length;
  const nextRequests = async (count: number) => {
    const target = treeRequests() + count;
    await expect.poll(treeRequests, { timeout: 3000 }).toBeGreaterThanOrEqual(target);
  };

  // VRChat updates the avatar ID first and keeps the previous name and parameters for about a second.
  fake.setTree(avatarTree('avtr_new', 'Old avatar', oldParameters));
  let requested = nextRequests(2);
  await fake.push(runtime.state.getStatus().listenPort!,
    { address: '/avatar/change', args: [{ type: 's', value: 'avtr_new' }] });
  await requested;
  expect(runtime.state.getCurrentAvatar()).toMatchObject({ id: 'avtr_new', name: null, parameterCount: 0 });

  // It then serves a tree without an ID or parameters until loading finishes.
  fake.setTree({ FULL_PATH: '/', CONTENTS: { avatar: { CONTENTS: { parameters: { CONTENTS: {} } } } } });
  requested = nextRequests(1);
  await requested;
  fake.setTree(avatarTree('avtr_new', 'New avatar', {
    First: { TYPE: 'i', VALUE: [1], ACCESS: 3 }, Second: { TYPE: 'i', VALUE: [2], ACCESS: 3 },
  }));
  await expect.poll(() => runtime.state.getCurrentAvatar(), { timeout: 5000 })
    .toMatchObject({ id: 'avtr_new', name: 'New avatar', parameterCount: 2 });
  expect(runtime.state.getParameter('Old')).toBeUndefined();
}, 10_000);

it('discovers OSCQuery at startup, confirms matching echoes and replaces avatar state', async () => {
  const fake = await fakeVrchat(avatarTree('avtr_initial', 'OSCQuery avatar', {
    'FT/v2/EyeLeft': { TYPE: 'f', VALUE: [0.25], ACCESS: 3 },
    ReadOnly: { TYPE: 'i', VALUE: [42], ACCESS: 1 },
  }));
  discovery.port = Number(fake.baseUrl.port);
  const runtime = new VrchatMcpServer(parseCliArgs(['--no-local-config'], {}));
  onTestFinished(() => runtime.shutdown());
  const client = await connectInMemory(runtime);
  await runtime.start();

  const port = runtime.state.getStatus().listenPort!;
  await expect.poll(() => call(client, 'get_current_avatar')).toEqual({
    id: 'avtr_initial', name: 'OSCQuery avatar', source: 'oscquery', fullFaceTracking: null, parameterCount: 2,
  });
  expect(fake.queryRequests).toEqual(expect.arrayContaining(['/?HOST_INFO', '/']));
  expect(await call(client, 'get_connection_status')).toMatchObject({
    oscqueryConnected: true, oscqueryBaseUrl: fake.baseUrl.origin, vrcOscPort: fake.port,
  });
  const ownQueryPort = runtime.state.getStatus().oscqueryHttpPort;
  const ownQuery = 'http://127.0.0.1:' + ownQueryPort;
  expect(await fetch(ownQuery + '/?HOST_INFO').then(res => res.json())).toMatchObject({
    OSC_IP: '127.0.0.1', OSC_PORT: port, OSC_TRANSPORT: 'UDP',
  });
  expect(await fetch(ownQuery + '/avatar/name').then(res => res.json())).toMatchObject({ TYPE: 's', ACCESS: 2 });
  expect(await call(client, 'list_avatar_parameters', { search: 'eye', writableOnly: true, limit: 1 })).toMatchObject({
    total: 1, parameters: [{ name: 'FT/v2/EyeLeft', type: 'Float', value: 0.25 }],
  });
  expect(await call(client, 'list_avatar_parameters', { writableOnly: true, offset: 1 })).toMatchObject({
    total: 1, offset: 1, parameters: [],
  });

  const eye = '/avatar/parameters/FT/v2/EyeLeft';
  fake.setEcho(message => message.address === eye);
  const update = (value: number, confirmTimeoutMs = 1000) => call(client, 'set_avatar_parameters', {
    parameters: [{ name: 'FT/v2/EyeLeft', value }], confirmTimeoutMs,
  });
  expect(await update(1)).toMatchObject({ results: [{ value: 1, type: 'Float', deliveryStatus: 'confirmed' }] });
  expect(fake.received).toContainEqual(expect.objectContaining({ address: eye, args: [{ type: 'f', value: 1 }] }));
  expect(await readJson(client, 'vrchat://avatar/parameters/FT%2Fv2%2FEyeLeft')).toMatchObject({ value: 1 });
  expect(await update(0.1)).toMatchObject({ results: [{ value: Math.fround(0.1), deliveryStatus: 'confirmed' }] });

  fake.setEcho(() => false);
  const writing = update(0.5, 250);
  await expect.poll(() => fake.received.at(-1)?.args).toEqual([{ type: 'f', value: 0.5 }]);
  await fake.push(port, { address: eye, args: [{ type: 'f', value: 0.75 }] });
  expect(await writing).toMatchObject({ results: [{ value: 0.5, deliveryStatus: 'unconfirmed' }] });
  expect(runtime.state.getParameter('FT/v2/EyeLeft')?.value).toBe(0.75);

  const unknown = await client.callTool({ name: 'set_avatar_parameters', arguments: { parameters: [{ name: 'Typo', value: true }] } });
  expect(unknown).toMatchObject({ isError: true, structuredContent: { error: expect.stringMatching(/no parameter named "Typo"/) } });
  expect(fake.received.some(message => message.address === '/avatar/parameters/Typo')).toBe(false);

  // VRChat echoes and stores an ID it cannot load, but keeps serving the previous avatar's tree.
  const loadedTree = fake.queryRequests.length;
  const rejected = client.callTool({ name: 'change_avatar', arguments: { avatarId: 'avtr_invalid', timeoutMs: 800 } });
  await expect.poll(() => fake.received.at(-1)).toMatchObject({
    address: '/avatar/change', args: [{ type: 's', value: 'avtr_invalid' }],
  });
  fake.setTree(avatarTree('avtr_invalid', 'OSCQuery avatar', {
    'FT/v2/EyeLeft': { TYPE: 'f', VALUE: [0.75], ACCESS: 3 }, ReadOnly: { TYPE: 'i', VALUE: [42], ACCESS: 1 },
  }));
  await fake.push(port, { address: '/avatar/change', args: [{ type: 's', value: 'avtr_invalid' }] });
  expect(await rejected).toMatchObject({ isError: true, structuredContent: { error: expect.stringMatching(/did not load/) } });
  expect(fake.queryRequests.length).toBeGreaterThan(loadedTree);

  const snapshotsBeforeChange = fake.queryRequests.filter(path => path === '/').length;
  const change = call(client, 'change_avatar', { avatarId: 'avtr_next', timeoutMs: 1500 });
  await expect.poll(() => fake.received.at(-1)).toMatchObject({
    address: '/avatar/change', args: [{ type: 's', value: 'avtr_next' }],
  });
  // A real load clears the tree before the new avatar appears.
  fake.setTree({ FULL_PATH: '/', CONTENTS: { avatar: { CONTENTS: { parameters: { CONTENTS: {} } } } } });
  await fake.push(port, { address: '/avatar/change', args: [{ type: 's', value: 'avtr_next' }] });
  expect(await change).toMatchObject({ avatarId: 'avtr_next', deliveryStatus: 'confirmed' });
  await expect.poll(() => fake.queryRequests.filter(path => path === '/').length).toBeGreaterThan(snapshotsBeforeChange);
  // Even after the first fetch of the old tree, the old parameters stay cleared.
  expect(runtime.state.getCurrentAvatar()).toMatchObject({ id: 'avtr_next', parameterCount: 0 });
  fake.setTree(avatarTree('avtr_next', 'Replacement', {
    Toggle: { TYPE: 'F', VALUE: [false], ACCESS: 3 }, VRCEmote: { TYPE: 'i', VALUE: [0], ACCESS: 3 },
  }));
  await expect.poll(() => runtime.state.getCurrentAvatar()).toMatchObject({ name: 'Replacement', parameterCount: 2 });
  expect(runtime.state.getParameter('FT/v2/EyeLeft')).toBeUndefined();

  const timedOut = await client.callTool({ name: 'change_avatar', arguments: { avatarId: 'avtr_missing', timeoutMs: 30 } });
  expect(timedOut).toMatchObject({ isError: true, structuredContent: { error: expect.stringMatching(/Timed out/) } });
  expect(runtime.state.getCurrentAvatar().id).toBe('avtr_next');
  expect(await call(client, 'set_avatar_emote', { emote: 2 })).toMatchObject({ emote: 2, deliveryStatus: 'sent' });
  await expect.poll(() => fake.received.at(-1)).toMatchObject({
    address: '/avatar/parameters/VRCEmote', args: [{ type: 'i', value: 2 }],
  });
});
