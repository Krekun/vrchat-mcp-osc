import { expect, it } from 'vitest';
import { call, connectInMemory, createRuntime, fakeVrchat, readJson } from '../helpers/fixtures.js';
import type { OscTypedArg } from '../../src/osc/codec.js';

it('sends typed inputs, progress, chat drafts and typing over UDP', async () => {
  const fake = await fakeVrchat();
  fake.setEcho(message => !message.address.startsWith('/chatbox/input'));
  const runtime = createRuntime('--no-local-config', '--osc-send-port', String(fake.port), '--chatbox-draft-by-default');
  await runtime.start();
  const client = await connectInMemory(runtime);
  const progress: number[] = [];
  const moving = await client.callTool({ name: 'move_avatar', arguments: { direction: 'left', duration: 0.05 } }, {
    onprogress: update => progress.push(update.progress),
  });
  expect(moving.structuredContent).toEqual({ address: '/input/MoveLeft', interrupted: false });
  expect(progress).toEqual([0, 1]);
  await call(client, 'look_avatar', { direction: 'right', duration: 0.05 });
  await call(client, 'set_input_axis', { axis: 'Vertical', value: -0.5 });
  await call(client, 'trigger_input_button', { button: 'Jump', durationMs: 50 });
  await call(client, 'trigger_input_button', { button: 'Voice', action: 'press' });
  await call(client, 'trigger_input_button', { button: 'Voice', action: 'release' });
  await call(client, 'trigger_input_button', { button: 'Run', action: 'press' });
  expect(await call(client, 'stop_all_inputs')).toEqual({ resetCount: 2 });
  await call(client, 'set_chatbox_typing', { typing: true });
  await call(client, 'set_chatbox_typing', { typing: false });
  expect(await call(client, 'send_chatbox_message', { message: 'よろしく🙂', notification: false })).toMatchObject({
    characters: 5, lines: 1, send_immediately: false, notification: false,
  });
  expect(await call(client, 'send_chatbox_message', {
    message: 'x'.repeat(145), send_immediately: true, truncate: true,
  })).toMatchObject({ characters: 144, truncated: true, send_immediately: true, notification: true });

  await expect.poll(() => fake.received.length).toBe(16);
  const messages = fake.received.map(({ address, args }) => [address, args]);
  const i = (value: number): OscTypedArg[] => [{ type: 'i', value }];
  const f = (value: number): OscTypedArg[] => [{ type: 'f', value }];
  expect(messages.slice(0, 10)).toEqual([
    ['/input/MoveLeft', i(1)], ['/input/MoveLeft', i(0)],
    ['/input/LookRight', i(1)], ['/input/LookRight', i(0)],
    ['/input/Vertical', f(-0.5)], ['/input/Jump', i(1)], ['/input/Jump', i(0)],
    ['/input/Voice', i(1)], ['/input/Voice', i(0)], ['/input/Run', i(1)],
  ]);
  expect(messages.slice(10, 12)).toEqual(expect.arrayContaining([['/input/Vertical', f(0)], ['/input/Run', i(0)]]));
  expect(messages.slice(12)).toEqual([
    ['/chatbox/typing', [{ type: 'T' }]], ['/chatbox/typing', [{ type: 'F' }]],
    ['/chatbox/input', [{ type: 's', value: 'よろしく🙂' }, { type: 'F' }, { type: 'F' }]],
    ['/chatbox/input', [{ type: 's', value: 'x'.repeat(144) }, { type: 'T' }, { type: 'T' }]],
  ]);
  await expect.poll(() => readJson(client, 'vrchat://osc/recent')).toEqual(expect.arrayContaining([
    expect.objectContaining({ address: '/input/Vertical', value: -0.5 }),
    expect.objectContaining({ address: '/chatbox/typing', value: null }),
  ]));
});
