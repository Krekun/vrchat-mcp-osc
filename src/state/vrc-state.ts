import { setTimeout as sleep } from 'node:timers/promises';
import { avatarIdSchema, type CliConfig } from '../config/cli.js';
import { type OscMessage, type OscTypedArg } from '../osc/codec.js';
import { loadLocalConfig, sanitizeName, type LocalAvatar } from '../osc/local-config.js';
import {
  avatarFullFaceTrackingAddress, avatarParameterPrefix, fetchOscQuerySnapshot, isCameraAddress, isVrSystemAddress, parameterType,
  readOscBoolean, type OscQueryParameter, type OscQueryPeer, type OscQuerySnapshot, type OscScalar, type OscValue,
} from '../osc/oscquery.js';
import { logger } from '../utils/logger.js';

export type OscSender = (address: string, args: readonly OscTypedArg[], host?: string, port?: number) => Promise<number>;
type AvatarSource = 'oscquery' | 'osc-event' | 'local-config' | 'unknown';
export type AvatarParameterState = OscQueryParameter;

export interface ConnectionStatus {
  oscqueryConnected: boolean;
  oscqueryBaseUrl: string | null;
  vrcOscHost: string;
  vrcOscPort: number;
  listenHost: string;
  listenPort: number | null;
  oscqueryHttpPort: number | null;
  activeUserId: string | null;
  lastReceivedAt: string | null;
}

interface Avatar {
  id: string | null;
  name: string | null;
  source: AvatarSource;
  /** Whether the avatar supports native Unified Expressions face tracking, when VRChat has reported it. */
  fullFaceTracking: boolean | null;
  parameters: Map<string, AvatarParameterState>;
}

interface RecentOsc {
  address: string;
  value: OscValue;
  receivedAt: string;
}

type StateEvent = { kind: 'avatar'; id: string } | { kind: 'parameter'; name: string; value: OscValue };
type StateListener = (event: StateEvent) => void;
type WaitKey = { kind: 'avatar' } | { kind: 'parameter'; name: string };

/** Distinct avatar parameters kept per avatar; new names beyond this are ignored. */
export const maxParameters = 2048;
/** Distinct camera and dolly addresses kept; new addresses beyond this are ignored. */
export const maxCameraEntries = 256;
/** Largest string or blob (as base64) stored from an incoming OSC packet, in UTF-8 bytes. */
export const maxScalarBytes = 16 * 1024;
/** Concurrent echo and avatar-change waits. */
export const maxPendingWaits = 128;

function valueOf(arg: OscTypedArg): OscScalar {
  switch (arg.type) {
    case 'T': return true;
    case 'F': return false;
    case 'b': return arg.value.toString('base64');
    case 'f': return Number.isFinite(arg.value) ? arg.value : null;
    default: return arg.value;
  }
}

// Like valueOf, but drops oversized strings and blobs before they are stored or encoded.
function receivedValueOf(arg: OscTypedArg): OscScalar {
  if (arg.type === 'b') return Math.ceil(arg.value.length / 3) * 4 > maxScalarBytes ? null : valueOf(arg);
  const value = valueOf(arg);
  if (typeof value === 'string' && value.length * 3 > maxScalarBytes &&
    Buffer.byteLength(value, 'utf8') > maxScalarBytes) return null;
  return value;
}

// Adds new keys only while the map is below its limit; existing keys can always be updated.
function setCapped<K, V>(map: Map<K, V>, key: K, value: V, limit: number): boolean {
  if (map.size >= limit && !map.has(key)) return false;
  map.set(key, value);
  return true;
}

function numericArg(value: number, int: boolean): OscTypedArg {
  if (int && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647) return { type: 'i', value };
  if (!int && Number.isFinite(Math.fround(value))) return { type: 'f', value: Math.fround(value) };
  throw new Error(int ? 'Expected a signed 32-bit integer.' : 'Expected a finite OSC float.');
}

export function toAvatarArgument(rawValue: string | number | boolean, type: AvatarParameterState['type']): OscTypedArg {
  const text = typeof rawValue === 'string' ? rawValue.trim().toLowerCase() : rawValue;
  const value = text === 'true' ? true : text === 'false' ? false :
    typeof text === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/.test(text) ? Number(text) : text;
  const inferred = type === 'Unknown' ? typeof value === 'boolean' ? 'Bool' :
    typeof value === 'number' && Number.isInteger(value) ? 'Int' : 'Float' : type;
  if (inferred === 'Bool') {
    if (value === true || value === 1) return { type: 'T' };
    if (value === false || value === 0) return { type: 'F' };
    throw new Error('Expected true, false, 1, or 0 for an OSC boolean.');
  }
  if (inferred === 'Int' || inferred === 'Float') {
    if (typeof value === 'string') throw new Error('Expected a numeric avatar parameter value.');
    return numericArg(Number(value), inferred === 'Int');
  }
  throw new Error('Only Bool, Int, and Float avatar parameters can be set.');
}

function matchesEcho(value: OscValue, expected: OscScalar): boolean {
  if (typeof expected === 'boolean' && typeof value === 'number') return value === Number(expected);
  return value === expected;
}

interface PreviousQuery {
  name: string;
  parameterNames: Set<string>;
}

// True when the tree still describes the avatar that was worn before.
function repeatsPrevious(snapshot: OscQuerySnapshot, previous: PreviousQuery | undefined): boolean {
  return previous !== undefined && snapshot.avatarName !== null &&
    sanitizeName(snapshot.avatarName) === previous.name &&
    snapshot.parameters.size === previous.parameterNames.size &&
    Array.from(snapshot.parameters.keys()).every(name => previous.parameterNames.has(name));
}

// While an avatar loads, VRChat first updates only the ID, then clears the tree, then fills it in.
const avatarLoadDelays = [0, 100, 250, 500, 1000, 2000];
const recentCapacity = 200;
/** Upper bound on distinct `/tracking/vrsystem/*` addresses kept, so a noisy peer cannot grow state. */
export const vrSystemCapacity = 64;
const stopError = () => new Error('VRChat state is shutting down.');

export class VrcState {
  private readonly status: ConnectionStatus;
  private avatar: Avatar = { id: null, name: null, source: 'unknown', fullFaceTracking: null, parameters: new Map() };
  private avatarGeneration = 0;
  private oscName?: string;
  private queryName?: string;
  private previousQuery?: PreviousQuery;
  private queryParameters = new Map<string, OscQueryParameter>();
  private liveParameters = new Map<string, { value: OscValue; type: AvatarParameterState['type'] }>();
  private outputNames = new Map<string, string>();
  private confirmedLocalInputs = new Set<string>();
  private localAvatars = new Map<string, LocalAvatar>();
  readonly cameraState = new Map<string, OscValue>();
  readonly cameraRanges = new Map<string, unknown[] | null>();
  private readonly liveCamera = new Map<string, OscValue>();
  readonly vrSystemState = new Map<string, OscValue>();
  private readonly liveVrSystem = new Set<string>();
  private readonly recent = new Array<RecentOsc>(recentCapacity);
  private recentIndex = 0;
  private recentCount = 0;
  private readonly avatarListeners = new Set<StateListener>();
  private readonly parameterListeners = new Map<string, Set<StateListener>>();
  private pendingWaits = 0;
  private readonly lifetime = new AbortController();
  private refreshAbort?: AbortController;
  private refresh?: Promise<void>;
  private peer?: OscQueryPeer;

  constructor(private readonly config: CliConfig, private readonly sender: OscSender) {
    this.status = {
      oscqueryConnected: false, oscqueryBaseUrl: null, vrcOscHost: config.oscSendHost, vrcOscPort: config.oscSendPort,
      listenHost: config.oscReceiveHost, listenPort: null, oscqueryHttpPort: null, activeUserId: null, lastReceivedAt: null,
    };
  }

  getStatus(): ConnectionStatus { return { ...this.status }; }
  getAvatarGeneration(): number { return this.avatarGeneration; }
  isParameterWritableConfirmed(name: string): boolean {
    return this.queryParameters.get(name)?.writable === true || this.confirmedLocalInputs.has(name);
  }
  getCurrentAvatar() {
    const { id, name, source, fullFaceTracking, parameters } = this.avatar;
    return { id, name, source, fullFaceTracking, parameterCount: parameters.size };
  }
  getParameter(name: string): AvatarParameterState | undefined { return this.avatar.parameters.get(name); }
  listParameters(): AvatarParameterState[] { return Array.from(this.avatar.parameters.values()); }
  getLocalAvatar(id: string): LocalAvatar | undefined { return this.localAvatars.get(id); }
  listLocalAvatars(): LocalAvatar[] { return Array.from(this.localAvatars.values()); }
  getRecentOsc(): RecentOsc[] {
    const oldest = (this.recentIndex + recentCapacity - this.recentCount) % recentCapacity;
    return Array.from({ length: this.recentCount }, (_, index) => this.recent[(oldest + index) % recentCapacity]!);
  }

  setListenPort(port: number): void { this.status.listenPort = port; }
  setOscQueryHttpPort(port: number): void { this.status.oscqueryHttpPort = port; }

  setOscQueryPeer(peer: OscQueryPeer | null): Promise<void> {
    if (!peer || peer.baseUrl !== this.peer?.baseUrl) {
      // Camera and VR system state from a previous VRChat instance must not leak into the new one.
      this.liveCamera.clear();
      this.cameraState.clear();
      this.cameraRanges.clear();
      this.vrSystemState.clear();
      this.liveVrSystem.clear();
    }
    this.peer = peer ?? undefined;
    this.status.oscqueryConnected = Boolean(peer);
    this.status.oscqueryBaseUrl = peer?.baseUrl ?? null;
    this.status.vrcOscHost = peer?.oscHost ?? this.config.oscSendHost;
    this.status.vrcOscPort = peer?.oscPort ?? this.config.oscSendPort;
    return this.refreshAvatar();
  }

  sendOsc(address: string, args: readonly OscTypedArg[]): Promise<number> {
    return this.sender(address, args, this.status.vrcOscHost, this.status.vrcOscPort);
  }

  pinOscSender(): OscSender {
    const { vrcOscHost, vrcOscPort } = this.status;
    return (address, args) => this.sender(address, args, vrcOscHost, vrcOscPort);
  }

  receive(message: OscMessage): void {
    if (this.lifetime.signal.aborted) return;
    const { address, args } = message;
    const values = args.map(receivedValueOf);
    const value: OscValue = values.length > 1 ? values : values[0] ?? null;
    const receivedAt = new Date().toISOString();
    this.status.lastReceivedAt = receivedAt;
    this.recent[this.recentIndex] = { address, value: address.startsWith('/chatbox/') ? null : value, receivedAt };
    this.recentIndex = (this.recentIndex + 1) % recentCapacity;
    this.recentCount = Math.min(this.recentCount + 1, recentCapacity);

    if (address === '/avatar/change' && typeof value === 'string' && avatarIdSchema.safeParse(value).success) {
      this.resetAvatar(value, 'osc-event');
      this.publish({ kind: 'avatar', id: value });
      void this.refreshAvatar();
      return;
    }
    if (address === '/avatar/name' && typeof value === 'string') {
      this.oscName = sanitizeName(value);
      this.resolveName();
      return;
    }
    if (address === avatarFullFaceTrackingAddress) {
      const enabled = readOscBoolean(value);
      if (enabled !== null) this.avatar.fullFaceTracking = enabled;
      return;
    }
    if (isVrSystemAddress(address)) {
      if (this.vrSystemState.has(address) || this.vrSystemState.size < vrSystemCapacity) {
        this.vrSystemState.set(address, value);
        this.liveVrSystem.add(address);
      }
      return;
    }
    const name = this.outputNames.get(address) ?? (address.startsWith(avatarParameterPrefix) ?
      address.slice(avatarParameterPrefix.length) : undefined);
    if (name) {
      const previous = this.avatar.parameters.get(name);
      const type = parameterType(args[0]?.type);
      // Ignore new names once the avatar is at capacity, so a flood of random addresses cannot grow memory.
      const known = previous !== undefined;
      if (known || (this.avatar.parameters.size < maxParameters && this.liveParameters.size < maxParameters)) {
        setCapped(this.liveParameters, name, { value, type }, maxParameters);
        this.avatar.parameters.set(name, previous ? { ...previous, value, type: previous.type === 'Unknown' ? type : previous.type } :
          { name, address, type, value, writable: true, range: null });
        this.publish({ kind: 'parameter', name, value });
      }
    }
    if (isCameraAddress(address)) {
      setCapped(this.liveCamera, address, value, maxCameraEntries);
      setCapped(this.cameraState, address, value, maxCameraEntries);
    }
  }

  private resetAvatar(id: string, source: AvatarSource): void {
    this.avatarGeneration++;
    if (id !== this.avatar.id && !this.config.vrcUserId) {
      this.localAvatars.clear();
      this.status.activeUserId = null;
    }
    // VRChat repeats the change event after loading, so keep the reference when the ID is unchanged.
    if (id !== this.avatar.id) {
      this.previousQuery = this.queryName === undefined ? undefined :
        { name: this.queryName, parameterNames: new Set(this.queryParameters.keys()) };
    }
    this.avatar = { id, name: null, source, fullFaceTracking: null, parameters: new Map() };
    this.queryName = undefined;
    this.queryParameters.clear();
    this.oscName = undefined;
    this.liveParameters.clear();
    this.outputNames.clear();
    this.confirmedLocalInputs.clear();
  }

  private resolveName(): void {
    const local = this.avatar.id ? this.localAvatars.get(this.avatar.id)?.name : undefined;
    this.avatar.name = this.queryName ?? this.oscName ?? local ?? null;
    if (this.queryName !== undefined) this.avatar.source = 'oscquery';
    else if (this.oscName !== undefined) this.avatar.source = 'osc-event';
    else if (local !== undefined && this.avatar.source === 'unknown') this.avatar.source = 'local-config';
  }

  async reloadLocalAvatars(): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    const avatar = this.avatar;
    const local = await loadLocalConfig(this.config, avatar.id);
    this.lifetime.signal.throwIfAborted();
    if (avatar !== this.avatar) return;
    this.localAvatars = local.avatars;
    this.status.activeUserId = local.activeUserId;
    this.applyParameters();
    this.resolveName();
  }

  refreshAvatar(): Promise<void> {
    if (this.lifetime.signal.aborted) return Promise.resolve();
    this.refreshAbort?.abort();
    this.refreshAbort = new AbortController();
    this.refresh ??= this.drainRefreshes();
    return this.refresh;
  }

  private async drainRefreshes(): Promise<void> {
    while (this.refreshAbort && !this.lifetime.signal.aborted) {
      const controller = this.refreshAbort;
      try { await this.rebuildAvatar(controller.signal); }
      catch {
        if (!controller.signal.aborted) logger.warn('Could not rebuild VRChat avatar state');
      }
      if (this.refreshAbort === controller) this.refreshAbort = undefined;
    }
    this.refresh = undefined;
  }

  private async rebuildAvatar(signal: AbortSignal): Promise<void> {
    const peer = this.peer;
    const id = this.avatar.id;
    const fromEvent = this.avatar.source === 'osc-event';
    const preliminary = await loadLocalConfig(this.config, id);
    signal.throwIfAborted();
    this.localAvatars = preliminary.avatars;
    this.status.activeUserId = preliminary.activeUserId;
    this.applyParameters();
    this.resolveName();
    if (!peer) return;

    let snapshot: OscQuerySnapshot | undefined;
    const delays = fromEvent && id ? avatarLoadDelays : [0];
    for (const [attempt, delay] of delays.entries()) {
      if (delay) await sleep(delay, undefined, { signal });
      try {
        snapshot = await fetchOscQuerySnapshot(peer.baseUrl, signal);
      } catch {
        signal.throwIfAborted();
        logger.debug('Could not fetch the VRChat OSCQuery snapshot');
        continue;
      }
      if (!fromEvent || !id) break;
      const loading = snapshot.avatarId ? snapshot.avatarId !== id : snapshot.parameters.size === 0;
      // Two avatars can share a name and parameters, so accept a matching tree on the last attempt.
      const stale = attempt < delays.length - 1 && repeatsPrevious(snapshot, this.previousQuery);
      if (!loading && !stale) break;
      snapshot = undefined;
    }
    signal.throwIfAborted();
    if (!snapshot) return;

    const queryId = avatarIdSchema.safeParse(snapshot.avatarId);
    if (queryId.success && queryId.data !== this.avatar.id) {
      const selected = await loadLocalConfig(this.config, queryId.data);
      signal.throwIfAborted();
      this.resetAvatar(queryId.data, 'oscquery');
      this.localAvatars = selected.avatars;
      this.status.activeUserId = selected.activeUserId;
    }
    if (snapshot.avatarName) this.queryName = sanitizeName(snapshot.avatarName);
    if (snapshot.avatarFullFaceTracking !== null) this.avatar.fullFaceTracking = snapshot.avatarFullFaceTracking;
    this.queryParameters = snapshot.parameters;
    this.applyParameters();
    this.cameraRanges.clear();
    for (const [address, parameter] of snapshot.cameraParameters) {
      if (!this.liveCamera.has(address)) setCapped(this.cameraState, address, parameter.value, maxCameraEntries);
      setCapped(this.cameraRanges, address, parameter.range, maxCameraEntries);
    }
    for (const [address, parameter] of snapshot.vrSystemParameters) {
      if (this.liveVrSystem.has(address) || parameter.value === null) continue;
      if (this.vrSystemState.has(address) || this.vrSystemState.size < vrSystemCapacity) this.vrSystemState.set(address, parameter.value);
    }
    this.resolveName();
  }

  private applyParameters(): void {
    const parameters = new Map<string, AvatarParameterState>();
    const outputNames = new Map<string, string>();
    const confirmedLocalInputs = new Set<string>();
    const local = this.avatar.id ? this.localAvatars.get(this.avatar.id) : undefined;
    for (const item of local?.parameters ?? []) {
      if (!item.name) continue;
      const endpoint = item.input ?? item.output;
      if (item.input) confirmedLocalInputs.add(item.name);
      if (item.output) outputNames.set(item.output.address, item.name);
      if (endpoint) setCapped(parameters, item.name, {
        name: item.name, address: endpoint.address, type: parameterType(endpoint.type), value: null,
        writable: Boolean(item.input), range: null,
      }, maxParameters);
    }
    for (const [name, parameter] of this.queryParameters) setCapped(parameters, name, {
      ...parameter, type: parameter.type === 'Unknown' ? parameters.get(name)?.type ?? 'Unknown' : parameter.type,
    }, maxParameters);
    for (const [name, live] of this.liveParameters) {
      const previous = parameters.get(name);
      setCapped(parameters, name, previous ? { ...previous, value: live.value, type: previous.type === 'Unknown' ? live.type : previous.type } :
        { name, address: avatarParameterPrefix + name, type: live.type, value: live.value, writable: true, range: null }, maxParameters);
    }
    this.avatar.parameters = parameters;
    this.outputNames = outputNames;
    this.confirmedLocalInputs = confirmedLocalInputs;
  }

  private publish(event: StateEvent): void {
    const listeners = event.kind === 'avatar' ? this.avatarListeners : this.parameterListeners.get(event.name);
    if (!listeners) return;
    for (const listener of Array.from(listeners)) listener(event);
  }

  private addListener(key: WaitKey, listener: StateListener): void {
    if (key.kind === 'avatar') { this.avatarListeners.add(listener); return; }
    let listeners = this.parameterListeners.get(key.name);
    if (!listeners) this.parameterListeners.set(key.name, listeners = new Set());
    listeners.add(listener);
  }

  private removeListener(key: WaitKey, listener: StateListener): void {
    if (key.kind === 'avatar') { this.avatarListeners.delete(listener); return; }
    const listeners = this.parameterListeners.get(key.name);
    if (!listeners) return;
    listeners.delete(listener);
    if (!listeners.size) this.parameterListeners.delete(key.name);
  }

  /** Number of echo and avatar-change waits currently registered. */
  getPendingWaitCount(): number { return this.pendingWaits; }

  private waitFor<T>(key: WaitKey, match: (event: StateEvent) => T | undefined, timeoutMs: number,
    signal?: AbortSignal): Promise<T | null> {
    const combined = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    // Thrown synchronously so callers fail before sending anything.
    if (this.pendingWaits >= maxPendingWaits) {
      throw new Error(`Too many pending VRChat confirmations (limit ${maxPendingWaits}). Try again later.`);
    }
    const promise = new Promise<T | null>((resolve, reject) => {
      combined.throwIfAborted();
      let active = true;
      const cleanup = () => {
        if (!active) return;
        active = false;
        this.pendingWaits--;
        clearTimeout(timer);
        this.removeListener(key, listener);
        combined.removeEventListener('abort', abort);
      };
      const abort = () => { cleanup(); reject(combined.reason); };
      const listener = (event: StateEvent) => {
        const value = match(event);
        if (value !== undefined) { cleanup(); resolve(value); }
      };
      const timer = setTimeout(() => { cleanup(); resolve(null); }, timeoutMs);
      this.pendingWaits++;
      this.addListener(key, listener);
      combined.addEventListener('abort', abort, { once: true });
    });
    // UDP send completion can arrive after cancellation of this wait.
    void promise.catch(() => {});
    return promise;
  }

  waitForAvatarChange(avatarId: string, timeoutMs: number, signal?: AbortSignal): Promise<string | null> {
    return this.waitFor({ kind: 'avatar' }, event => event.kind === 'avatar' && event.id === avatarId ? event.id : undefined,
      timeoutMs, signal);
  }

  /** Describes the avatar tree currently loaded, for telling a real load apart from a bare ID echo. */
  captureAvatarTree(): PreviousQuery | undefined {
    return this.queryName === undefined ? undefined :
      { name: this.queryName, parameterNames: new Set(this.queryParameters.keys()) };
  }

  /**
   * VRChat echoes /avatar/change and stores the requested ID even when the avatar cannot be loaded,
   * so the echo alone does not prove a change. A real load first clears the OSCQuery tree and then
   * replaces it with the new avatar. Resolves true once either is seen, or when OSCQuery is unavailable.
   */
  async waitForAvatarLoad(avatarId: string, before: PreviousQuery | undefined, timeoutMs: number,
    signal?: AbortSignal): Promise<boolean> {
    const peer = this.peer;
    if (!peer) return true;
    const combined = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      combined.throwIfAborted();
      try {
        const snapshot = await fetchOscQuerySnapshot(peer.baseUrl, combined);
        if (!snapshot.avatarId && snapshot.parameters.size === 0) return true;
        if (snapshot.avatarId === avatarId && !repeatsPrevious(snapshot, before)) return true;
      } catch {
        combined.throwIfAborted();
        logger.debug('Could not fetch the VRChat OSCQuery snapshot');
      }
      await sleep(Math.max(0, Math.min(100, deadline - Date.now())), undefined, { signal: combined });
    }
    return false;
  }

  waitForParameterValue(name: string, timeoutMs: number, signal?: AbortSignal): Promise<OscValue> {
    return this.waitFor({ kind: 'parameter', name }, event => event.kind === 'parameter' && event.name === name ? event.value : undefined,
      timeoutMs, signal);
  }

  async setAvatarParameter(name: string, rawValue: string | number | boolean,
    confirmTimeoutMs = 0, signal?: AbortSignal) {
    this.lifetime.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (!name || name.includes('\0') || /[\s*?{},[\]]/u.test(name)) throw new Error('Invalid avatar parameter name.');
    const parameter = this.avatar.parameters.get(name);
    // Once the avatar's parameter list is known, a missing name is almost always a typo VRChat would silently drop.
    if (!parameter && this.avatar.parameters.size > 0) {
      throw new Error(`The current avatar has no parameter named "${name}". Use list_avatar_parameters to see valid names.`);
    }
    if (parameter && !parameter.writable) throw new Error('The avatar parameter is read-only.');
    const address = parameter?.address ?? avatarParameterPrefix + name;
    const arg = toAvatarArgument(rawValue, parameter?.type ?? 'Unknown');
    const value = valueOf(arg);
    const owner = this.avatar;
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const echo = confirmTimeoutMs > 0 ? this.waitFor({ kind: 'parameter', name }, event => event.kind === 'parameter' && event.name === name &&
      this.avatar === owner && matchesEcho(event.value, value) ? true : undefined, confirmTimeoutMs, combined) : undefined;
    try {
      const bytes = await this.sendOsc(address, [arg]);
      const deliveryStatus = echo ? (await echo ? 'confirmed' : 'unconfirmed') : 'sent';
      return { name, address, type: parameterType(arg.type), value, bytes, deliveryStatus } as const;
    } finally {
      controller.abort();
    }
  }

  async stop(): Promise<void> {
    this.lifetime.abort(stopError());
    this.refreshAbort?.abort();
    await this.refresh;
    this.status.listenPort = null;
    this.status.oscqueryHttpPort = null;
    this.status.oscqueryConnected = false;
    this.status.oscqueryBaseUrl = null;
  }
}
