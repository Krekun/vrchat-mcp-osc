import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InputController } from '../../src/state/input-controller.js';
import type { OscSender } from '../../src/state/vrc-state.js';

// Route the promise-based timer through Vitest's fake global clock.
vi.mock('node:timers/promises', () => ({
  setTimeout: (delay: number, value: undefined, { signal }: { signal: AbortSignal }) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve(value);
    }, delay);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  }),
}));

const button = (name: string, value: number) => ['/input/' + name, [{ type: 'i', value }]];
const axis = (name: string, value: number) => ['/input/' + name, [{ type: 'f', value }]];

describe('input controller', () => {
  const send = vi.fn<OscSender>();
  let controller: InputController;

  beforeEach(() => {
    vi.useFakeTimers();
    send.mockReset().mockResolvedValue(16);
    controller = new InputController(send);
  });

  afterEach(async () => {
    try {
      await controller.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds MoveLeft for exactly duration seconds with integer button tags', async () => {
    const moving = controller.move('left', 0.125);
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.calls).toEqual([button('MoveLeft', 1)]);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(124);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(send.mock.calls).toEqual([button('MoveLeft', 1), button('MoveLeft', 0)]);
    await expect(moving).resolves.toEqual({ address: '/input/MoveLeft', interrupted: false });
  });

  it('accepts 0.05 and 10 seconds and rejects out-of-range, non-finite and invalid tap durations', async () => {
    expect(() => controller.move('left', 0.049)).toThrow(/Duration/);
    expect(() => controller.move('left', 10.001)).toThrow(/Duration/);
    expect(() => controller.look('left', NaN)).toThrow(/Duration/);
    await expect(controller.button('Jump', 'tap', 49)).rejects.toThrow(/Duration/);
    await expect(controller.button('Jump', 'tap', 1001)).rejects.toThrow(/Duration/);
    expect(send).not.toHaveBeenCalled();

    const shortest = controller.move('left', 0.05);
    await vi.advanceTimersByTimeAsync(50);
    await expect(shortest).resolves.toMatchObject({ interrupted: false });
    const longest = controller.look('right', 10);
    await vi.advanceTimersByTimeAsync(9999);
    expect(send.mock.calls.at(-1)).toEqual(button('LookRight', 1));
    await vi.advanceTimersByTimeAsync(1);
    await expect(longest).resolves.toMatchObject({ interrupted: false });
    expect(send.mock.calls.at(-1)).toEqual(button('LookRight', 0));
  });

  it('releases a conflicting movement but leaves a simultaneous look active', async () => {
    const moving = controller.move('left', 10);
    const looking = controller.look('right', 10);
    await vi.advanceTimersByTimeAsync(0);
    await controller.setAxis('Horizontal', 0.5);
    await expect(moving).resolves.toMatchObject({ interrupted: true });
    expect(send.mock.calls).toEqual([button('MoveLeft', 1), button('LookRight', 1),
      button('MoveLeft', 0), axis('Horizontal', 0.5)]);

    expect(await controller.stopAll()).toBe(2);
    await expect(looking).resolves.toMatchObject({ interrupted: true });
    expect(send.mock.calls.slice(4)).toEqual([button('LookRight', 0), axis('Horizontal', 0)]);
    expect(await controller.stopAll()).toBe(0);
  });

  it('releases all active inputs and clears waits after abort', async () => {
    const abort = new AbortController();
    await controller.setAxis('Vertical', 1);
    const tap = controller.button('Jump', 'tap', 1000, abort.signal);
    const rejection = expect(tap).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    abort.abort();
    await rejection;
    expect(send.mock.calls).toEqual([axis('Vertical', 1), button('Jump', 1),
      axis('Vertical', 0), button('Jump', 0)]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('neutralizes active axes and the failed button after a send error', async () => {
    await controller.setAxis('GrabAxisRight', 0.5);
    send.mockRejectedValueOnce(new Error('UDP send failed'));
    await expect(controller.button('Jump', 'tap')).rejects.toThrow('UDP send failed');
    expect(send.mock.calls).toEqual([axis('GrabAxisRight', 0.5), button('Jump', 1),
      axis('GrabAxisRight', 0), button('Jump', 0)]);
    expect(await controller.stopAll()).toBe(0);
  });

  it('keeps LookVertical and left-hand axes active alongside horizontal look and releases them together', async () => {
    await controller.setAxis('LookHorizontal', 0.5);
    await controller.setAxis('LookVertical', -0.25);
    await controller.setAxis('UseAxisLeft', 1);
    await controller.setAxis('GrabAxisLeft', 0.75);
    expect(send.mock.calls).toEqual([axis('LookHorizontal', 0.5), axis('LookVertical', -0.25),
      axis('UseAxisLeft', 1), axis('GrabAxisLeft', 0.75)]);
    expect(await controller.stopAll()).toBe(4);
    expect(send.mock.calls.slice(4)).toEqual([axis('LookHorizontal', 0), axis('LookVertical', 0),
      axis('UseAxisLeft', 0), axis('GrabAxisLeft', 0)]);
  });
});
