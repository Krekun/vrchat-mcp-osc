import { EventEmitter } from 'node:events';
import { expect, it, onTestFinished, vi } from 'vitest';
import { parseCliArgs } from '../../src/config/cli.js';
import { VrchatMcpServer } from '../../src/mcp/server.js';
import { maxFaceTrackingBlobBytes } from '../../src/mcp/tools/tracking.js';
import type { OscTypedArg } from '../../src/osc/codec.js';
import { vrSystemCapacity } from '../../src/state/vrc-state.js';
import { avatarTree } from '../helpers/fake-vrchat.js';
import { call, connectInMemory, createRuntime, fakeVrchat, readJson } from '../helpers/fixtures.js';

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

const f = (...values: number[]): OscTypedArg[] => values.map(value => ({ type: 'f', value }));

function trackingTree(id: string, name: string, fullFaceTracking: boolean) {
  const base = avatarTree(id, name);
  const pose = (...values: number[]) => ({ CONTENTS: { pose: { TYPE: 'ffffff', VALUE: values, ACCESS: 1 } } });
  return {
    ...base,
    CONTENTS: {
      ...base.CONTENTS,
      avatar: { CONTENTS: { ...base.CONTENTS.avatar.CONTENTS,
        avatarfullfacetracking: { TYPE: 'T', VALUE: [fullFaceTracking], ACCESS: 1 } } },
      tracking: { CONTENTS: { vrsystem: { CONTENTS: {
        head: pose(0, 1.6, 0, 0, 0, 0), leftwrist: pose(-0.3, 1, 0.2, 0, 0, 0), rightwrist: pose(0.3, 1, 0.2, 0, 0, 0),
      } } } },
    },
  };
}

it('maps every eye tracking endpoint and the face tracking blob to typed datagrams', async () => {
  const fake = await fakeVrchat();
  const runtime = createRuntime('--no-local-config', '--osc-send-port', String(fake.port));
  await runtime.start();
  const client = await connectInMemory(runtime);

  expect(await call(client, 'set_osc_eye_tracking', { eyesClosedAmount: 0.5, eyeLook: { mode: 'centerPitchYaw', pitch: 10, yaw: -20 } }))
    .toEqual({ addresses: ['/tracking/eye/EyesClosedAmount', '/tracking/eye/CenterPitchYaw'], bytes: expect.any(Number) });
  const looks = [
    [{ mode: 'centerPitchYawDist', pitch: 5, yaw: 6, distance: 2 }, '/tracking/eye/CenterPitchYawDist', f(5, 6, 2)],
    [{ mode: 'centerVec', x: 0, y: 0.5, z: 1 }, '/tracking/eye/CenterVec', f(0, 0.5, 1)],
    [{ mode: 'centerVecFull', x: 0, y: 1, z: 3 }, '/tracking/eye/CenterVecFull', f(0, 1, 3)],
    [{ mode: 'leftRightPitchYaw', leftPitch: 1, leftYaw: 2, rightPitch: 3, rightYaw: 4 }, '/tracking/eye/LeftRightPitchYaw', f(1, 2, 3, 4)],
    [{ mode: 'leftRightVec', left: { x: -0.25, y: 0, z: 1 }, right: { x: 0.25, y: 0, z: 1 } }, '/tracking/eye/LeftRightVec',
      f(-0.25, 0, 1, 0.25, 0, 1)],
  ] as const;
  for (const [eyeLook, address] of looks) {
    expect(await call(client, 'set_osc_eye_tracking', { eyeLook })).toMatchObject({ addresses: [address] });
  }
  for (const args of [{}, { eyesClosedAmount: 1.5 }, { eyeLook: { mode: 'centerPitchYawDist', pitch: 0, yaw: 0, distance: -1 } },
    { eyeLook: { mode: 'unknown', x: 0 } }]) {
    expect(await client.callTool({ name: 'set_osc_eye_tracking', arguments: args })).toMatchObject({ isError: true });
  }

  const blob = Buffer.from(Array.from({ length: 37 }, (_, index) => index));
  expect(await call(client, 'set_osc_face_tracking', { data: blob.toString('base64') }))
    .toEqual({ address: '/tracking/face/v1', blobBytes: 37, bytes: expect.any(Number) });
  const largest = Buffer.alloc(maxFaceTrackingBlobBytes, 7);
  expect(await call(client, 'set_osc_face_tracking', { data: largest.toString('base64') })).toMatchObject({ blobBytes: maxFaceTrackingBlobBytes });
  for (const [data, error] of [['', /empty/], [Buffer.alloc(maxFaceTrackingBlobBytes + 1).toString('base64'), /exceeds/],
    ['not base64!', /./]] as const) {
    expect(await client.callTool({ name: 'set_osc_face_tracking', arguments: { data } })).toMatchObject({
      isError: true, content: [{ type: 'text', text: expect.stringMatching(error) }],
    });
  }

  await expect.poll(() => fake.received.length).toBe(9);
  expect(fake.received.map(({ address, args }) => [address, args])).toEqual([
    ['/tracking/eye/EyesClosedAmount', f(0.5)], ['/tracking/eye/CenterPitchYaw', f(10, -20)],
    ...looks.map(([, address, args]) => [address, args]),
    ['/tracking/face/v1', [{ type: 'b', value: blob }]], ['/tracking/face/v1', [{ type: 'b', value: largest }]],
  ]);
});

it('drives LookVertical and left-hand axes with horizontal look and releases them with stop_all_inputs', async () => {
  const fake = await fakeVrchat();
  const runtime = createRuntime('--no-local-config', '--osc-send-port', String(fake.port));
  await runtime.start();
  const client = await connectInMemory(runtime);
  const axes = [['LookHorizontal', 0.5], ['LookVertical', -0.5], ['UseAxisLeft', 1], ['GrabAxisLeft', 0.25]] as const;
  for (const [axis, value] of axes) {
    expect(await call(client, 'set_input_axis', { axis, value })).toEqual({ address: '/input/' + axis, value });
  }
  expect(await call(client, 'stop_all_inputs')).toEqual({ resetCount: 4 });
  await expect.poll(() => fake.received.length).toBe(8);
  expect(fake.received.map(({ address, args }) => [address, args])).toEqual([
    ...axes.map(([axis, value]) => ['/input/' + axis, f(value)]),
    ...axes.map(([axis]) => ['/input/' + axis, f(0)]),
  ]);
});

it('tracks /avatar/avatarfullfacetracking and bounded /tracking/vrsystem state from incoming OSC', async () => {
  const fake = await fakeVrchat();
  const runtime = createRuntime('--no-local-config', '--osc-send-port', String(fake.port));
  await runtime.start();
  const client = await connectInMemory(runtime);
  const port = runtime.state.getStatus().listenPort!;
  expect(await call(client, 'get_current_avatar')).toMatchObject({ fullFaceTracking: null });

  await fake.push(port, { address: '/avatar/avatarfullfacetracking', args: [{ type: 'T' }] });
  await expect.poll(() => call(client, 'get_current_avatar')).toMatchObject({ fullFaceTracking: true });
  await fake.push(port, { address: '/avatar/avatarfullfacetracking', args: [{ type: 'F' }] });
  await expect.poll(() => call(client, 'get_current_avatar')).toMatchObject({ fullFaceTracking: false });
  expect(await client.callTool({ name: 'open_vrchat_panel', arguments: {} })).toMatchObject({
    structuredContent: { avatar: { fullFaceTracking: false } },
  });
  // A new avatar has not reported its face tracking support yet.
  await fake.push(port, { address: '/avatar/change', args: [{ type: 's', value: 'avtr_next' }] });
  await expect.poll(() => call(client, 'get_current_avatar')).toMatchObject({ id: 'avtr_next', fullFaceTracking: null });

  await fake.push(port, { address: '/tracking/vrsystem/head/pose', args: f(0, 1.5, 0, 0, 90, 0) });
  await expect.poll(() => readJson(client, 'vrchat://tracking/vrsystem')).toEqual({
    '/tracking/vrsystem/head/pose': [0, 1.5, 0, 0, 90, 0],
  });
  for (let index = 0; index < vrSystemCapacity + 10; index++) {
    runtime.state.receive({ address: `/tracking/vrsystem/extra${index}/pose`, args: f(index) });
  }
  expect(runtime.state.vrSystemState.size).toBe(vrSystemCapacity);
  runtime.state.receive({ address: '/tracking/vrsystem/head/pose', args: f(1, 1.5, 0, 0, 0, 0) });
  expect(runtime.state.vrSystemState.get('/tracking/vrsystem/head/pose')).toEqual([1, 1.5, 0, 0, 0, 0]);
});

it('advertises camera, dolly and VR system output, reads OSCQuery poses, and refreshes on demand', async () => {
  const fake = await fakeVrchat();
  fake.setTree(trackingTree('avtr_face', 'Face avatar', true));
  discovery.port = Number(fake.baseUrl.port);
  const runtime = new VrchatMcpServer(parseCliArgs(['--no-local-config', '--osc-receive-port', '0', '--oscquery-http-port', '0'], {}));
  onTestFinished(() => runtime.shutdown());
  const client = await connectInMemory(runtime);
  await runtime.start();

  await expect.poll(() => call(client, 'get_current_avatar')).toEqual({
    id: 'avtr_face', name: 'Face avatar', source: 'oscquery', fullFaceTracking: true, parameterCount: 0,
  });
  expect(await readJson(client, 'vrchat://tracking/vrsystem')).toEqual({
    '/tracking/vrsystem/head/pose': [0, 1.6, 0, 0, 0, 0],
    '/tracking/vrsystem/leftwrist/pose': [-0.3, 1, 0.2, 0, 0, 0],
    '/tracking/vrsystem/rightwrist/pose': [0.3, 1, 0.2, 0, 0, 0],
  });

  const ownQuery = 'http://127.0.0.1:' + runtime.state.getStatus().oscqueryHttpPort;
  const get = (path: string) => fetch(ownQuery + path).then(response => response.json() as Promise<Record<string, unknown>>);
  const root = await get('/');
  expect(Object.keys(root.CONTENTS as object).sort()).toEqual(['avatar', 'dolly', 'tracking', 'usercamera']);
  expect(await get('/usercamera')).toMatchObject({ FULL_PATH: '/usercamera', ACCESS: 2 });
  expect(await get('/dolly')).toMatchObject({ FULL_PATH: '/dolly', ACCESS: 2 });
  expect(Object.keys((await get('/tracking/vrsystem')).CONTENTS as object).sort()).toEqual(['head', 'leftwrist', 'rightwrist']);
  for (const part of ['head', 'leftwrist', 'rightwrist']) {
    expect(await get(`/tracking/vrsystem/${part}/pose`)).toEqual({
      FULL_PATH: `/tracking/vrsystem/${part}/pose`, ACCESS: 2, TYPE: 'ffffff',
    });
  }
  expect(await get('/avatar/name')).toMatchObject({ TYPE: 's', ACCESS: 2 });

  // Live UDP poses win over the OSCQuery values that a later refresh reads.
  const port = runtime.state.getStatus().listenPort!;
  await fake.push(port, { address: '/tracking/vrsystem/head/pose', args: f(0, 1.75, 0, 0, 45, 0) });
  await expect.poll(() => readJson(client, 'vrchat://tracking/vrsystem')).toMatchObject({
    '/tracking/vrsystem/head/pose': [0, 1.75, 0, 0, 45, 0],
  });

  fake.setTree(trackingTree('avtr_face', 'Renamed face avatar', false));
  const requests = fake.queryRequests.length;
  expect(await call(client, 'refresh_oscquery')).toMatchObject({
    status: { oscqueryConnected: true, oscqueryBaseUrl: fake.baseUrl.origin, vrcOscPort: fake.port },
    avatar: { id: 'avtr_face', name: 'Renamed face avatar', source: 'oscquery', fullFaceTracking: false },
  });
  expect(fake.queryRequests.slice(requests)).toContain('/');
  expect(await readJson(client, 'vrchat://tracking/vrsystem')).toMatchObject({
    '/tracking/vrsystem/head/pose': [0, 1.75, 0, 0, 45, 0], '/tracking/vrsystem/leftwrist/pose': [-0.3, 1, 0.2, 0, 0, 0],
  });

  // A lost peer clears the peer-specific VR system state.
  await runtime.state.setOscQueryPeer(null);
  expect(await readJson(client, 'vrchat://tracking/vrsystem')).toEqual({});
});

it('refresh_oscquery reports the local state when OSCQuery is disabled', async () => {
  const client = await connectInMemory(createRuntime('--no-local-config'));
  expect(await call(client, 'refresh_oscquery')).toMatchObject({
    status: { oscqueryConnected: false, oscqueryBaseUrl: null },
    avatar: { id: null, fullFaceTracking: null, parameterCount: 0 },
  });
});
