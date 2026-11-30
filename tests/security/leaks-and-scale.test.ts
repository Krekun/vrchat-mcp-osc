import { createHook } from 'node:async_hooks';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it, onTestFinished, vi } from 'vitest';
import { parseCliArgs } from '../../src/config/cli.js';
import { VrchatMcpServer } from '../../src/mcp/server.js';
import { createRuntime, fakeVrchat } from '../helpers/fixtures.js';

it('processes 10,000 UDP datagrams with a 200-entry ring and no per-packet timers', async () => {
  const fake = await fakeVrchat();
  const runtime = createRuntime('--no-local-config');
  await runtime.start();
  const { state } = runtime;
  const port = state.getStatus().listenPort!;
  const address = '/input/Vertical';
  let received = 0;
  let processing = false;
  let timersCreated = 0;
  const receive = state.receive.bind(state);
  const observer = vi.spyOn(state, 'receive').mockImplementation(message => {
    processing = true;
    try {
      receive(message);
      if (message.address === address) received++;
    } finally {
      processing = false;
    }
  });
  const hook = createHook({ init(_id, type) {
    if (processing && type === 'Timeout') timersCreated++;
  } }).enable();

  try {
    // Keep each burst below typical UDP receive-buffer limits and verify that all packets reached state.
    const total = 10_000;
    const window = 50;
    for (let first = 0; first < total; first += window) {
      const end = Math.min(first + window, total);
      await Promise.all(Array.from({ length: end - first }, (_, index) =>
        fake.push(port, { address, args: [{ type: 'i', value: first + index }] })));
      await vi.waitUntil(() => received === end, { interval: 2, timeout: 1000 });
      expect(state.getRecentOsc()).toHaveLength(Math.min(end, 200));
    }

    expect(received).toBe(total);
    const recent = state.getRecentOsc();
    // UDP may be reordered within each burst.
    expect(recent.map(message => Number(message.value)).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 200 }, (_, n) => total - 200 + n),
    );
    expect(recent.every(message => message.address === address)).toBe(true);
    expect(timersCreated).toBe(0);
  } finally {
    hook.disable();
    observer.mockRestore();
  }
});

it('clears echo and avatar wait timers after confirmation, timeout and shutdown', async () => {
  vi.useFakeTimers();
  const state = createRuntime('--no-local-config').state;
  try {
    const abort = new AbortController();
    const echo = state.waitForParameterValue('Blend', 1000, abort.signal);
    expect(vi.getTimerCount()).toBe(1);
    state.receive({ address: '/avatar/parameters/Blend', args: [{ type: 'f', value: 1 }] });
    await expect(echo).resolves.toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    const timeout = state.waitForAvatarChange('avtr_next', 1000);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(timeout).resolves.toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    const pending = state.waitForParameterValue('Blend', 1000);
    const rejection = expect(pending).rejects.toThrow(/shutting down/);
    await state.stop();
    await rejection;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('starts two instances on distinct UDP and OSCQuery HTTP ports and releases all four', async () => {
  const config = parseCliArgs(['--no-local-config'], {});
  const first = new VrchatMcpServer(config);
  const second = new VrchatMcpServer(config);
  onTestFinished(async () => { await Promise.all([first.shutdown(), second.shutdown()]); });
  await Promise.all([first.start(), second.start()]);

  const bound = [first, second].map(({ state }) => state.getStatus());
  const udpPorts = bound.map(status => status.listenPort!);
  const httpPorts = bound.map(status => status.oscqueryHttpPort!);
  for (const ports of [udpPorts, httpPorts]) {
    expect(ports.every(port => port > 0)).toBe(true);
    expect(new Set(ports).size).toBe(2);
  }
  for (const [index, port] of httpPorts.entries()) {
    const res = await fetch('http://127.0.0.1:' + port + '/?HOST_INFO');
    expect(await res.json()).toMatchObject({ OSC_PORT: udpPorts[index] });
  }

  await Promise.all([first.shutdown(), second.shutdown()]);
  for (const runtime of [first, second]) {
    expect(runtime.state.getStatus()).toMatchObject({ listenPort: null, oscqueryHttpPort: null, oscqueryConnected: false });
  }
  for (const port of udpPorts) {
    const probe = createSocket('udp4');
    await once(probe.bind(port, '127.0.0.1'), 'listening');
    await new Promise<void>(resolve => probe.close(resolve));
  }
  for (const port of httpPorts) {
    const probe = createServer();
    await once(probe.listen(port, '127.0.0.1'), 'listening');
    await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  }
});
