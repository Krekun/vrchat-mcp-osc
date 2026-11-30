import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LivePoller, RpcQueue, SnapshotOrder } from '../../ui/src/rpc.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('runs three normal calls and reserves one concurrent slot for emergency stop', async () => {
  const queue = new RpcQueue();
  const started: number[] = [];
  const calls = Array.from({ length: 6 }, () => deferred<number>());
  const jobs = calls.map((call, index) => queue.run(async () => {
    started.push(index);
    return call.promise;
  }, { emergency: index >= 4 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(started).toEqual([0, 1, 2, 4]);
  calls[1]!.resolve(1);
  calls[4]!.resolve(4);
  await vi.advanceTimersByTimeAsync(0);
  expect(started).toEqual([0, 1, 2, 4, 3, 5]);
  calls.forEach((call, index) => call.resolve(index));
  await expect(Promise.all(jobs)).resolves.toEqual([0, 1, 2, 3, 4, 5]);
});

it('coalesces slider jobs while waiting for debounce, queue capacity and the previous write for a key', async () => {
  const queue = new RpcQueue();
  const started: number[] = [];
  const firstSend = deferred<number>();
  const slide = (n: number) => queue.run(async () => { started.push(n); return n === 2 ? firstSend.promise : n; }, { key: 'avatar:1:Blend' });
  const superseded = slide(1).catch((error: Error) => error.name);
  await vi.advanceTimersByTimeAsync(70);
  const first = slide(2);
  expect(await superseded).toBe('AbortError');
  await vi.advanceTimersByTimeAsync(119);
  expect(started).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(started).toEqual([2]);
  const queued = slide(3).catch((error: Error) => error.name);
  await vi.advanceTimersByTimeAsync(120);
  expect(started).toEqual([2]);
  const latest = slide(4);
  await vi.advanceTimersByTimeAsync(120);
  expect(await queued).toBe('AbortError');
  firstSend.resolve(2);
  await expect(first).resolves.toBe(2);
  await expect(latest).resolves.toBe(4);
  expect(started).toEqual([2, 4]);
});

it('releases slots when requests fail, time out or are cancelled, even if the host hangs', async () => {
  const queue = new RpcQueue();
  const hang = () => new Promise<never>(() => {});
  const timedOut = queue.run(hang, { timeoutMs: 200 }).catch((error: Error) => error.name);
  const input = queue.run(hang, { input: true }).catch((error: Error) => error.name);
  const fails = deferred<void>();
  const failed = queue.run(() => fails.promise).catch((error: Error) => error.message);
  const complete = vi.fn(async () => true);
  const waiting = [queue.run(complete), queue.run(complete), queue.run(complete)];
  await vi.advanceTimersByTimeAsync(0);
  expect(complete).not.toHaveBeenCalled();
  queue.cancelInputs();
  fails.reject(new Error('failed'));
  await vi.advanceTimersByTimeAsync(200);
  await expect(Promise.all([timedOut, input, failed])).resolves.toEqual(['TimeoutError', 'AbortError', 'failed']);
  await expect(Promise.all(waiting)).resolves.toEqual([true, true, true]);
  queue.close();
  await expect(queue.run(complete)).rejects.toMatchObject({ name: 'AbortError' });
});

it('rejects older snapshots and responses from a superseded avatar generation', () => {
  const snapshots = new SnapshotOrder();
  const slow = snapshots.issue();
  const fast = snapshots.issue();
  expect(snapshots.accept(fast, 5)).toBe(true);
  expect(snapshots.accept(slow, 6)).toBe(false);
  expect(snapshots.accept(snapshots.issue(), 4)).toBe(false);
  expect(snapshots.accept(snapshots.issue(), 5)).toBe(true);
  expect(snapshots.accept(snapshots.issue(), 6)).toBe(true);
});

it('waits two seconds after completion and resumes immediately when the view becomes visible', async () => {
  const first = deferred<void>();
  const fetch = vi.fn(async () => {}).mockImplementationOnce(() => first.promise);
  const poller = new LivePoller(fetch, vi.fn());
  await vi.advanceTimersByTimeAsync(4000);
  expect(fetch).not.toHaveBeenCalled();
  poller.setLive(true);
  await vi.advanceTimersByTimeAsync(4000);
  expect(fetch).toHaveBeenCalledTimes(1);
  first.resolve();
  await vi.advanceTimersByTimeAsync(1999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  poller.setHidden(true);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  poller.setHidden(false);
  expect(fetch).toHaveBeenCalledTimes(3);
  poller.setLive(false);
});

it('backs off to thirty seconds and resets the interval on success', async () => {
  const fetch = vi.fn(async () => {});
  for (let i = 0; i < 6; i++) fetch.mockRejectedValueOnce(new Error('unavailable'));
  const poller = new LivePoller(fetch, vi.fn());
  poller.setLive(true);
  let count = 1;
  for (const delay of [2000, 4000, 8000, 16000, 30000, 30000, 2000]) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(fetch).toHaveBeenCalledTimes(count);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(++count);
  }
  poller.setLive(false);
});

it('stops live polling ten minutes after the last interaction, including while hidden', async () => {
  const fetch = vi.fn(async () => {});
  const onIdle = vi.fn();
  const poller = new LivePoller(fetch, onIdle);
  poller.setLive(true);
  poller.setHidden(true);
  await vi.advanceTimersByTimeAsync(599_999);
  poller.activity();
  await vi.advanceTimersByTimeAsync(599_999);
  expect(onIdle).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(onIdle).toHaveBeenCalledTimes(1);
  poller.setHidden(false);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('treats only a declared serverTools capability as able to proxy tool calls', async () => {
  const { canCallServerTools } = await import('../../ui/src/rpc.js');
  expect(canCallServerTools(undefined)).toBe(false);
  expect(canCallServerTools({})).toBe(false);
  expect(canCallServerTools({ serverTools: {} })).toBe(true);
  expect(canCallServerTools({ serverTools: { listChanged: true } })).toBe(true);
});

it('reduces host bridge errors to a short single line without local paths', async () => {
  const { rpcErrorDetail } = await import('../../ui/src/rpc.js');
  expect(rpcErrorDetail(undefined)).toBeUndefined();
  expect(rpcErrorDetail(new Error('   '))).toBeUndefined();
  expect(rpcErrorDetail(new Error('Method not found:\n  tools/call'))).toBe('Method not found: tools/call');
  expect(rpcErrorDetail('Tool not allowed')).toBe('Tool not allowed');
  expect(rpcErrorDetail(new Error('Failed at C:\\Users\\someone\\x.js and /home/me/y'))).toBe('Failed at [path] and [path]');
  const detail = rpcErrorDetail(new Error('x'.repeat(500)));
  expect(detail).toHaveLength(160);
  expect(detail?.endsWith('…')).toBe(true);
});

it('probes undeclared hosts before falling back to chat or read-only mode', async () => {
  const { detectPanelMode } = await import('../../ui/src/rpc.js');
  const ok = vi.fn(async () => {});
  const fail = vi.fn(async () => { throw new Error('Method not found'); });
  await expect(detectPanelMode({ serverTools: {} }, fail)).resolves.toBe('direct');
  expect(fail).not.toHaveBeenCalled();
  await expect(detectPanelMode({}, ok)).resolves.toBe('direct');
  await expect(detectPanelMode({ message: { text: {} } }, fail)).resolves.toBe('chat');
  await expect(detectPanelMode(undefined, fail)).resolves.toBe('readonly');
});

it('asks the model to run one tool with exact JSON arguments', async () => {
  const { toolRequestMessage } = await import('../../ui/src/rpc.js');
  const text = toolRequestMessage('set_avatar_parameters', { parameters: [{ name: 'Wave', value: true }] });
  expect(text).toContain('`set_avatar_parameters`');
  expect(text).toContain('{"parameters":[{"name":"Wave","value":true}]}');
});
