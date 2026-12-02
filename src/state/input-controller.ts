import { setTimeout as sleep } from 'node:timers/promises';
import type { OscSender } from './vrc-state.js';

export const moveButtons = { forward: 'MoveForward', backward: 'MoveBackward', left: 'MoveLeft', right: 'MoveRight' } as const;
export const lookButtons = { left: 'LookLeft', right: 'LookRight' } as const;
// LookVertical and the left-hand axes have no movement group, so they combine freely with other axes.
export const inputAxes = ['Vertical', 'Horizontal', 'LookHorizontal', 'LookVertical', 'UseAxisRight', 'GrabAxisRight',
  'UseAxisLeft', 'GrabAxisLeft', 'MoveHoldFB', 'SpinHoldCwCcw', 'SpinHoldUD', 'SpinHoldLR'] as const;
export const inputButtons = ['Jump', 'Voice', 'Run', 'ComfortLeft', 'ComfortRight', 'DropRight', 'UseRight',
  'GrabRight', 'DropLeft', 'UseLeft', 'GrabLeft', 'PanicButton', 'QuickMenuToggleLeft', 'QuickMenuToggleRight', 'AFKToggle'] as const;

type Axis = typeof inputAxes[number];
type Button = typeof inputButtons[number];
type InputGroup = 'move' | 'look';
interface ActiveInput {
  address: string;
  type: 'i' | 'f';
  group?: InputGroup;
  interrupt: AbortController;
  send: OscSender;
  detach: () => void;
}

function validateDuration(value: number, min: number, max: number): void {
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`Duration must be between ${min} and ${max}.`);
}

export class InputController {
  private readonly active = new Map<string, ActiveInput>();
  private transitions = Promise.resolve();
  private closed = false;

  constructor(private readonly send: OscSender, private readonly pinSender: () => OscSender = () => send) {}

  move(direction: keyof typeof moveButtons, duration: number, signal?: AbortSignal) {
    validateDuration(duration, 0.05, 10);
    return this.hold(moveButtons[direction], duration * 1000, 'move', signal);
  }

  look(direction: keyof typeof lookButtons, duration: number, signal?: AbortSignal) {
    validateDuration(duration, 0.05, 10);
    return this.hold(lookButtons[direction], duration * 1000, 'look', signal);
  }

  async setAxis(axis: Axis, value: number, signal?: AbortSignal) {
    if (!Number.isFinite(value) || value < -1 || value > 1) throw new Error('Axis value must be between -1 and 1.');
    const group = axis === 'LookHorizontal' ? 'look' : axis === 'Vertical' || axis === 'Horizontal' ? 'move' : undefined;
    const address = `/input/${axis}`;
    await this.transition(address, 'f', value, group, signal);
    return { address, value };
  }

  async button(button: Button, action: 'tap' | 'press' | 'release' = 'tap', durationMs = 100, signal?: AbortSignal) {
    const address = `/input/${button}`;
    if (action === 'tap') {
      validateDuration(durationMs, 50, 1000);
      const result = await this.hold(button, durationMs, undefined, signal);
      return { ...result, action };
    }
    await this.transition(address, 'i', action === 'press' ? 1 : 0, undefined, signal);
    return { address, action, interrupted: false };
  }

  private async hold(button: string, durationMs: number, group?: InputGroup, signal?: AbortSignal) {
    const address = `/input/${button}`;
    const input = await this.transition(address, 'i', 1, group, signal);
    if (!input) throw new Error('The OSC input could not be activated.');
    try {
      const waitSignal = signal ? AbortSignal.any([signal, input.interrupt.signal]) : input.interrupt.signal;
      await sleep(durationMs, undefined, { signal: waitSignal });
      return { address, interrupted: false };
    } catch (error) {
      if (signal?.aborted) {
        await this.stopAll();
        throw error;
      }
      if (!input.interrupt.signal.aborted) {
        await this.stopAll();
        throw error;
      }
      return { address, interrupted: true };
    } finally {
      await this.exclusive(async () => {
        if (this.active.get(address) !== input) return;
        try { await this.release(input); }
        catch (error) {
          await this.releaseAll();
          throw error;
        }
      });
    }
  }

  private transition(address: string, type: ActiveInput['type'], value: number, group?: InputGroup, signal?: AbortSignal) {
    return this.exclusive(async () => {
      if (this.closed) throw new Error('The input controller is shutting down.');
      let activating: ActiveInput | undefined;
      try {
        signal?.throwIfAborted();
        let neutralSent = false;
        for (const input of this.active.values()) {
          if (input.address !== address && (!value || !group || group !== input.group)) continue;
          await this.release(input);
          if (input.address === address) neutralSent = true;
        }
        if (!value) {
          if (!neutralSent) await this.send(address, [{ type, value: 0 }]);
          return;
        }
        signal?.throwIfAborted();
        const abort = () => { void this.stopAll().catch(() => {}); };
        const input: ActiveInput = {
          address, type, group, interrupt: new AbortController(),
          send: this.pinSender(),
          detach: () => signal?.removeEventListener('abort', abort),
        };
        activating = input;
        signal?.addEventListener('abort', abort, { once: true });
        await input.send(address, [{ type, value }]);
        this.active.set(address, input);
        activating = undefined;
        signal?.throwIfAborted();
        return input;
      } catch (error) {
        // The attempted activation may have reached the peer. Try neutral once without
        // retaining an unconfirmed input if the transport is unavailable.
        await Promise.all([
          this.releaseAll(),
          activating && this.release(activating).catch(() => {}),
        ]);
        throw error;
      }
    });
  }

  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    const result = this.transitions.then(action);
    this.transitions = result.then(() => undefined, () => undefined);
    return result;
  }

  private async release(input: ActiveInput): Promise<void> {
    input.interrupt.abort();
    input.detach();
    await input.send(input.address, [{ type: input.type, value: 0 }]);
    this.active.delete(input.address);
  }

  private async releaseAll(): Promise<number> {
    const inputs = Array.from(this.active.values());
    const results = await Promise.allSettled(inputs.map(input => this.release(input)));
    if (results.some(result => result.status === 'rejected')) throw new Error('Could not reset all active OSC inputs.');
    return inputs.length;
  }

  stopAll(): Promise<number> { return this.exclusive(() => this.releaseAll()); }

  async close(): Promise<void> {
    this.closed = true;
    await this.stopAll();
  }
}
