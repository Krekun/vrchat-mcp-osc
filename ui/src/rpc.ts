const debounceMs = 120;
const pollMs = 2000;
const idleMs = 10 * 60_000;
const maxBackoffMs = 30_000;
const cancelled = () => new DOMException('The request was cancelled.', 'AbortError');

export function isCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

interface QueueOptions {
  key?: string;
  emergency?: boolean;
  input?: boolean;
  timeoutMs?: number;
}

interface Job {
  options: QueueOptions;
  controller: AbortController;
  delay?: ReturnType<typeof setTimeout>;
  start(): Promise<void>;
}

export class RpcQueue {
  private readonly waiting: Job[] = [];
  private readonly active = new Set<Job>();
  private closed = false;

  run<T>(operation: (signal: AbortSignal) => Promise<T>, options: QueueOptions = {}): Promise<T> {
    if (this.closed) return Promise.reject(cancelled());
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      const { signal } = controller;
      const job: Job = { options, controller, start: async () => {
        signal.removeEventListener('abort', abortWaiting);
        let abortRunning: () => void = () => {};
        const interruption = new Promise<never>((_resolve, rejectAbort) => {
          abortRunning = () => rejectAbort(signal.reason);
          signal.addEventListener('abort', abortRunning, { once: true });
        });
        const timeout = setTimeout(() => controller.abort(new DOMException('The request timed out.', 'TimeoutError')),
          options.timeoutMs ?? 10_000);
        // A host may ignore cancellation. The abort race still releases the queue slot.
        try { resolve(await Promise.race([Promise.resolve().then(() => {
          signal.throwIfAborted();
          return operation(signal);
        }), interruption])); }
        catch (error) { reject(error); }
        finally {
          clearTimeout(timeout);
          signal.removeEventListener('abort', abortRunning);
          this.active.delete(job);
          this.drain();
        }
      } };
      const abortWaiting = () => {
        reject(signal.reason);
        this.removeWaiting(job);
      };
      signal.addEventListener('abort', abortWaiting, { once: true });
      if (options.key !== undefined) {
        this.waiting.find(item => item.options.key === options.key)?.controller.abort(cancelled());
        job.delay = setTimeout(() => {
          job.delay = undefined;
          this.drain();
        }, debounceMs);
      }
      this.waiting.push(job);
      this.drain();
    });
  }

  private removeWaiting(job: Job): void {
    const index = this.waiting.indexOf(job);
    if (index < 0) return;
    clearTimeout(job.delay);
    this.waiting.splice(index, 1);
  }

  private drain(): void {
    if (this.closed) return;
    const active = Array.from(this.active);
    const emergencies = active.filter(job => job.options.emergency).length;
    let normal = active.length - emergencies;
    let emergencyAvailable = emergencies === 0;
    const keys = new Set(active.map(job => job.options.key));
    for (const job of [...this.waiting]) {
      const { key, emergency } = job.options;
      if (job.delay !== undefined || (key !== undefined && keys.has(key))) continue;
      if (emergency ? !emergencyAvailable : normal >= 3) continue;
      this.removeWaiting(job);
      this.active.add(job);
      if (emergency) emergencyAvailable = false;
      else normal++;
      keys.add(key);
      void job.start();
    }
  }

  cancelInputs(): void {
    for (const job of [...this.waiting, ...this.active]) {
      if (job.options.input) job.controller.abort(cancelled());
    }
  }

  close(): void {
    this.closed = true;
    for (const job of [...this.waiting, ...this.active]) job.controller.abort(cancelled());
  }
}

export class SnapshotOrder {
  private sequence = 0;
  private generation = 0;

  issue(): number { return ++this.sequence; }
  isCurrent(sequence: number): boolean { return sequence === this.sequence; }
  accept(sequence: number, generation: number): boolean {
    if (!this.isCurrent(sequence) || generation < this.generation) return false;
    this.generation = generation;
    return true;
  }
}

export class LivePoller {
  private live = false;
  private hidden = false;
  private running = false;
  private resumeImmediately = false;
  private failures = 0;
  private next?: ReturnType<typeof setTimeout>;
  private idle?: ReturnType<typeof setTimeout>;

  constructor(private readonly fetch: () => Promise<unknown>, private readonly onIdle: () => void) {}

  setLive(enabled: boolean): void {
    if (enabled === this.live) return;
    this.live = enabled;
    this.resumeImmediately = false;
    this.failures = 0;
    clearTimeout(this.next);
    clearTimeout(this.idle);
    if (!enabled) return;
    this.activity();
    this.tick();
  }

  setHidden(hidden: boolean): void {
    if (hidden === this.hidden) return;
    this.hidden = hidden;
    clearTimeout(this.next);
    if (!hidden && this.live) this.tick();
  }

  activity(): void {
    if (!this.live) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.setLive(false);
      this.onIdle();
    }, idleMs);
  }

  private tick(): void {
    if (!this.live || this.hidden) return;
    if (this.running) {
      this.resumeImmediately = true;
      return;
    }
    this.resumeImmediately = false;
    this.running = true;
    void this.poll();
  }

  private async poll(): Promise<void> {
    let delay = pollMs;
    try {
      await this.fetch();
      this.failures = 0;
    } catch {
      delay = Math.min(maxBackoffMs, pollMs * (2 ** Math.min(this.failures++, 4)));
    } finally {
      this.running = false;
      if (this.live && !this.hidden) {
        const wait = this.resumeImmediately ? 0 : delay;
        this.resumeImmediately = false;
        this.next = setTimeout(() => this.tick(), wait);
      }
    }
  }
}

const maxDetailLength = 160;

/** True only when the host declared that it proxies tools/call from the app to the MCP server. */
export function canCallServerTools(capabilities: { serverTools?: object } | undefined): boolean {
  return typeof capabilities?.serverTools === 'object' && capabilities.serverTools !== null;
}

/** True when the host accepts ui/message, so the panel can ask the model to run a tool for it. */
export function canSendMessages(capabilities: { message?: object } | undefined): boolean {
  return typeof capabilities?.message === 'object' && capabilities.message !== null;
}

/**
 * How the panel reaches VRChat tools.
 * - `direct`: the host proxies tools/call (declared, or a probe call succeeded).
 * - `chat`: no proxy, but the host accepts ui/message, so actions are handed to the model.
 * - `readonly`: neither path works.
 */
export type PanelMode = 'direct' | 'chat' | 'readonly';

/**
 * Picks the panel mode. Some hosts proxy tools/call without declaring serverTools,
 * so an undeclared host gets one probe call before the panel falls back.
 */
export async function detectPanelMode(
  capabilities: { serverTools?: object; message?: object } | undefined,
  probe: () => Promise<unknown>,
): Promise<PanelMode> {
  if (canCallServerTools(capabilities)) return 'direct';
  try {
    await probe();
    return 'direct';
  } catch {
    return canSendMessages(capabilities) ? 'chat' : 'readonly';
  }
}

/** Chat text asking the model to run one VRChat tool with exact arguments. */
export function toolRequestMessage(name: string, args: Record<string, unknown>): string {
  return `From the VRChat control panel: run the \`${name}\` tool with these arguments, then reply briefly.\n` +
    `\`\`\`json\n${JSON.stringify(args)}\n\`\`\``;
}

/**
 * Short, single-line reason for a failed host call, shown next to the generic message.
 * Hosts report proxy failures as JSON-RPC errors, so the message is the only clue the user gets.
 */
export function rpcErrorDetail(error: unknown): string | undefined {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;
  const text = raw?.replace(/\s+/gu, ' ')
    // Host errors can echo local paths. Keep the reason, drop the location.
    .replace(/\bfile:\/\/\S+|\b[a-z]:[\\/]\S*|\\\\\S+|(?<![\w/])\/(?:home|users|tmp|var|private|mnt|opt|root)\/\S*/giu, '[path]')
    .trim();
  if (!text) return undefined;
  return text.length > maxDetailLength ? `${text.slice(0, maxDetailLength - 1)}…` : text;
}
