import { expect, it } from 'vitest';
import type { OscTypedArg } from '../../src/osc/codec.js';
import { modeSettleMs } from '../../src/mcp/tools/camera.js';
import { call, connectInMemory, createRuntime, fakeVrchat, readJson } from '../helpers/fixtures.js';

it('maps camera, dolly, tracker, and opt-in OSC operations to typed datagrams', async () => {
  const fake = await fakeVrchat();
  fake.setEcho(({ address }) => address.startsWith('/usercamera/') || address.startsWith('/dolly/'));
  const runtime = createRuntime('--no-local-config', '--osc-send-port', String(fake.port),
    '--allow-raw-osc', '--raw-osc-prefixes', '/custom/');
  await runtime.start();
  const client = await connectInMemory(runtime);
  const position = { x: 1, y: -2, z: 0.5 };
  const rotation = { x: 90, y: 0, z: -45 };
  const f = (...values: number[]): OscTypedArg[] => values.map(value => ({ type: 'f', value }));

  const cameraStarted = performance.now();
  expect(await call(client, 'control_user_camera', {
    mode: 2, pose: { ...position, rx: 90, ry: 0, rz: -45 }, toggles: { Lock: false }, sliders: { Zoom: 1 }, action: 'Capture',
  })).toMatchObject({
    addresses: ['/usercamera/Mode', '/usercamera/Pose', '/usercamera/Lock', '/usercamera/Zoom', '/usercamera/Capture'],
  });
  // VRChat ignores commands that follow a mode switch too closely.
  expect(performance.now() - cameraStarted).toBeGreaterThanOrEqual(modeSettleMs - 20);
  const dolly = [
    [{ action: 'play' }, '/dolly/Play', [{ type: 'T' }]],
    [{ action: 'stop' }, '/dolly/Play', [{ type: 'F' }]],
    [{ action: 'play_delayed', delaySeconds: 2.5 }, '/dolly/PlayDelayed', f(2.5)],
    [{ action: 'import', filePath: 'fixture/path.json' }, '/dolly/Import', [{ type: 's', value: 'fixture/path.json' }]],
    [{ action: 'export', filePath: 'fixture/output.json' }, '/dolly/Export', [{ type: 's', value: 'fixture/output.json' }]],
    [{ action: 'export_local' }, '/dolly/ExportLocal', []],
  ] as const;
  for (const [input, address] of dolly) {
    expect(await call(client, 'control_camera_dolly', input)).toMatchObject({ action: input.action, address });
  }
  expect(await call(client, 'set_osc_tracker', { target: 8, position, rotation })).toMatchObject({
    target: 8, addresses: ['/tracking/trackers/8/position', '/tracking/trackers/8/rotation'],
  });
  await call(client, 'set_osc_tracker', { target: 'head', position });
  expect(await call(client, 'send_osc_message', { address: '/custom/blob', args: [{ type: 'b', value: 'AQID' }] }))
    .toMatchObject({ address: '/custom/blob', bytes: expect.any(Number) });
  for (const address of ['/customized/blob', '/avatar/parameters/Other']) {
    const result = await client.callTool({ name: 'send_osc_message', arguments: { address } });
    expect(result).toMatchObject({ isError: true, structuredContent: { error: expect.stringMatching(/permitted prefixes/) } });
  }

  await expect.poll(() => fake.received.length).toBe(15);
  expect(fake.received.map(({ address, args }) => [address, args])).toEqual([
    ['/usercamera/Mode', [{ type: 'i', value: 2 }]], ['/usercamera/Pose', f(1, -2, 0.5, 90, 0, -45)],
    ['/usercamera/Lock', [{ type: 'F' }]], ['/usercamera/Zoom', f(1)], ['/usercamera/Capture', [{ type: 'T' }]],
    ...dolly.map(([, address, args]) => [address, args]),
    ['/tracking/trackers/8/position', f(1, -2, 0.5)], ['/tracking/trackers/8/rotation', f(90, 0, -45)],
    ['/tracking/trackers/head/position', f(1, -2, 0.5)],
    ['/custom/blob', [{ type: 'b', value: Buffer.from([1, 2, 3]) }]],
  ]);
  await expect.poll(() => readJson(client, 'vrchat://camera/state')).toMatchObject({
    '/usercamera/Pose': [1, -2, 0.5, 90, 0, -45], '/usercamera/Mode': 2, '/dolly/Play': false,
  });
});
