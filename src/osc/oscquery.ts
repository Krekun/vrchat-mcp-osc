import { createServer, type Server } from 'node:http';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import Bonjour from 'bonjour-service';
import { isLoopbackHost } from '../config/cli.js';
import { logger } from '../utils/logger.js';

/** Maximum accepted size of a `/?HOST_INFO` response body. */
export const maxHostInfoBytes = 64 * 1024;
/** Maximum accepted size of an OSCQuery tree (`/`) response body. */
export const maxTreeBytes = 2 * 1024 * 1024;
/** Maximum number of nodes (including the root) accepted in an OSCQuery tree. */
export const maxTreeNodes = 4096;
/** Maximum nesting depth (root is depth 0) accepted in an OSCQuery tree. */
export const maxTreeDepth = 32;
/** Maximum number of entries accepted in a node's VALUE array. */
export const maxValueArrayLength = 64;
/** Maximum number of entries accepted in a node's RANGE array. */
export const maxRangeEntries = 16;
/** Maximum UTF-8 byte length of a single OSC address (FULL_PATH or path derived from CONTENTS keys). */
export const maxPathLength = 512;
/** Maximum cumulative UTF-8 bytes of every queued or visited OSC address, bounding path amplification. */
export const maxTotalPathBytes = 256 * 1024;

export const avatarParameterPrefix = '/avatar/parameters/';
export type OscScalar = boolean | number | string | null;
export type OscValue = OscScalar | OscScalar[];
export type OscParameterType = 'Bool' | 'Int' | 'Float' | 'String' | 'Unknown';

export interface OscQueryParameter {
  name: string;
  address: string;
  type: OscParameterType;
  value: OscValue;
  writable: boolean;
  range: unknown[] | null;
}

export interface OscQuerySnapshot {
  avatarId: string | null;
  avatarName: string | null;
  parameters: Map<string, OscQueryParameter>;
  cameraParameters: Map<string, OscQueryParameter & { oscType: string | null }>;
  /** `/avatar/avatarfullfacetracking`, or null when the tree does not report it. */
  avatarFullFaceTracking: boolean | null;
  /** `/tracking/vrsystem/*` pose nodes keyed by full OSC address. */
  vrSystemParameters: Map<string, OscQueryParameter>;
}

export const avatarFullFaceTrackingAddress = '/avatar/avatarfullfacetracking';
export const vrSystemPrefix = '/tracking/vrsystem/';

export function parameterType(tag: unknown): OscParameterType {
  switch (tag) {
    case 'T': case 'F': case 'Bool': return 'Bool';
    case 'i': case 'Int': return 'Int';
    case 'f': case 'Float': return 'Float';
    case 's': case 'String': return 'String';
    default: return 'Unknown';
  }
}

export function isCameraAddress(address: string): boolean {
  return address.startsWith('/usercamera/') || address.startsWith('/dolly/');
}

export function isVrSystemAddress(address: string): boolean {
  return address.startsWith(vrSystemPrefix);
}

/** Reads an OSC boolean reported as true/false, 1/0 or the `T`/`F` tags; anything else is unknown. */
export function readOscBoolean(value: unknown): boolean | null {
  if (value === true || value === 1 || value === 'T') return true;
  if (value === false || value === 0 || value === 'F') return false;
  return null;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function readScalar(value: unknown): OscScalar {
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/**
 * Reduces an OSCQuery RANGE entry to plain `{ MIN?, MAX?, VALS? }` with finite numeric bounds and
 * at most `maxValueArrayLength` scalar VALS, so arbitrarily nested peer data is never retained.
 */
function sanitizeRangeEntry(value: unknown): Record<string, number | OscScalar[]> | null {
  const entry = asRecord(value);
  if (!entry) return null;
  const result: Record<string, number | OscScalar[]> = {};
  if (finiteNumber(entry.MIN)) result.MIN = entry.MIN;
  if (finiteNumber(entry.MAX)) result.MAX = entry.MAX;
  if (Array.isArray(entry.VALS)) {
    if (entry.VALS.length > maxValueArrayLength) {
      throw new Error(`OSCQuery RANGE VALS exceeded ${maxValueArrayLength} entries.`);
    }
    result.VALS = entry.VALS.map(readScalar);
  }
  return result;
}

export function parseOscQueryTree(rootNode: unknown): OscQuerySnapshot {
  if (!asRecord(rootNode)) throw new Error('Invalid OSCQuery root node.');
  const snapshot: OscQuerySnapshot = {
    avatarId: null, avatarName: null, parameters: new Map(), cameraParameters: new Map(),
    avatarFullFaceTracking: null, vrSystemParameters: new Map(),
  };
  const pending: { value: unknown; path: string; pathBytes: number; depth: number }[] =
    [{ value: rootNode, path: '/', pathBytes: 1, depth: 0 }];
  const seen = new WeakSet<object>();
  let nodeCount = 1;
  // Every address is charged in UTF-8 bytes before it is built or queued, including addresses of
  // malformed children, so the expanded paths can never outgrow the budget.
  let totalPathBytes = 1;
  const pathTooLong = () => new Error(`OSCQuery path exceeded ${maxPathLength} bytes.`);
  const charge = (bytes: number) => {
    totalPathBytes += bytes;
    if (totalPathBytes > maxTotalPathBytes) throw new Error(`OSCQuery paths exceeded ${maxTotalPathBytes} bytes in total.`);
  };
  /** UTF-8 byte length, or Infinity once the string is certainly longer than maxPathLength. */
  const utf8Bytes = (text: string) => text.length > maxPathLength ? Infinity : Buffer.byteLength(text, 'utf8');
  while (pending.length) {
    const entry = pending.pop();
    if (!entry) break;
    const node = asRecord(entry.value);
    if (!node || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node.VALUE) && node.VALUE.length > maxValueArrayLength) {
      throw new Error(`OSCQuery VALUE array exceeded ${maxValueArrayLength} entries.`);
    }
    if (Array.isArray(node.RANGE) && node.RANGE.length > maxRangeEntries) {
      throw new Error(`OSCQuery RANGE array exceeded ${maxRangeEntries} entries.`);
    }
    let address = entry.path;
    let addressBytes = entry.pathBytes;
    if (typeof node.FULL_PATH === 'string' && node.FULL_PATH.startsWith('/')) {
      const fullPathBytes = utf8Bytes(node.FULL_PATH);
      if (fullPathBytes > maxPathLength) throw pathTooLong();
      // The queued path was already charged; an override only costs what it adds beyond that.
      if (fullPathBytes > addressBytes) charge(fullPathBytes - addressBytes);
      address = node.FULL_PATH;
      addressBytes = fullPathBytes;
    }
    const values = Array.isArray(node.VALUE) ? node.VALUE.map(readScalar) : [];
    const first = values[0];
    if (address === '/avatar/change' && typeof first === 'string') snapshot.avatarId = first;
    if (address === '/avatar/name' && typeof first === 'string') snapshot.avatarName = first;
    if (address === avatarFullFaceTrackingAddress) snapshot.avatarFullFaceTracking = readOscBoolean(first);
    const isAvatarParameter = address.startsWith(avatarParameterPrefix) && address.length > avatarParameterPrefix.length;
    const isVrSystem = isVrSystemAddress(address) && address.length > vrSystemPrefix.length;
    if ((isAvatarParameter || isVrSystem || isCameraAddress(address)) && (typeof node.TYPE === 'string' || Array.isArray(node.VALUE))) {
      const oscType = typeof node.TYPE === 'string' ? node.TYPE.replace(/^,/, '') : null;
      const type = parameterType(oscType);
      const name = isAvatarParameter ? address.slice(avatarParameterPrefix.length) :
        isVrSystem ? address.slice(vrSystemPrefix.length) : address.slice(address.lastIndexOf('/') + 1);
      const range: unknown[] | null = Array.isArray(node.RANGE) ? node.RANGE.map(sanitizeRangeEntry) : null;
      const value = type === 'Bool' && (first === 0 || first === 1) ? Boolean(first) : values.length > 1 ? values : first ?? null;
      const parameter = { name, address, type, value, writable: node.ACCESS === 2 || node.ACCESS === 3, range };
      if (isAvatarParameter) snapshot.parameters.set(name, parameter);
      else if (isVrSystem) snapshot.vrSystemParameters.set(address, parameter);
      else snapshot.cameraParameters.set(address, { ...parameter, oscType });
    }
    const contents = asRecord(node.CONTENTS);
    if (!contents) continue;
    const depth = entry.depth + 1;
    const parentPath = address.endsWith('/') ? address.slice(0, -1) : address;
    const parentBytes = address.endsWith('/') ? addressBytes - 1 : addressBytes;
    for (const name in contents) {
      if (!Object.hasOwn(contents, name)) continue;
      if (depth > maxTreeDepth) throw new Error(`OSCQuery tree exceeded the maximum depth of ${maxTreeDepth}.`);
      if (++nodeCount > maxTreeNodes) throw new Error(`OSCQuery tree exceeded ${maxTreeNodes} nodes.`);
      const childBytes = parentBytes + 1 + utf8Bytes(name);
      if (childBytes > maxPathLength) throw pathTooLong();
      charge(childBytes);
      pending.push({ value: contents[name], path: `${parentPath}/${name}`, pathBytes: childBytes, depth });
    }
  }
  return snapshot;
}

const sizeError = () => new Error('OSCQuery response exceeded the maximum size.');

/**
 * Fetches and parses a JSON document from an OSCQuery peer, refusing bodies larger than `maxBytes`.
 * The declared Content-Length is checked first, and the body is streamed so that an undeclared or
 * lying length is cut off as soon as the limit is crossed.
 */
export async function fetchJson(url: URL, maxBytes = maxTreeBytes, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(1500);
  const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`OSCQuery returned HTTP ${response.status}.`);
  }
  const declared = response.headers.get('content-length')?.trim();
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw sizeError();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw sizeError();
      }
      chunks.push(value);
    }
  }
  return JSON.parse(new TextDecoder('utf-8').decode(Buffer.concat(chunks, total)));
}

export async function fetchOscQuerySnapshot(baseUrl: string | URL, signal?: AbortSignal): Promise<OscQuerySnapshot> {
  return parseOscQueryTree(await fetchJson(new URL('/', baseUrl), maxTreeBytes, signal));
}

const isIpv4 = (value: unknown): value is string => typeof value === 'string' && isIP(value) === 4;

/** True only for IPv4 literals in 127.0.0.0/8. Hostnames (including `localhost`) are never accepted. */
export function isLoopbackIpv4(value: unknown): value is string {
  return isIpv4(value) && isLoopbackHost(value);
}

/**
 * True for IPv4 literals that may be probed when LAN OSCQuery discovery is enabled: private
 * RFC 1918 ranges (10/8, 172.16/12, 192.168/16), carrier-grade NAT 100.64/10 and loopback 127/8.
 * Public unicast, 0/8, link-local, multicast, reserved and broadcast addresses are rejected.
 */
export function isAllowedLanIpv4(value: unknown): value is string {
  if (!isIpv4(value)) return false;
  const [first = 0, second = 0] = value.split('.').map(Number);
  return first === 10 || first === 127 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 100 && second >= 64 && second <= 127);
}

const isValidPort = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;

/** A snapshot of this machine's interface addresses. */
export function localInterfaceAddresses(): Set<string> {
  return new Set(Object.values(networkInterfaces()).flatMap(entries => entries?.map(entry => entry.address) ?? []));
}

/**
 * True when an mDNS packet's UDP source address (bonjour `referer`) is this machine: loopback or one
 * of its own interface addresses. A missing referer is treated as local (bonjour sets it for every
 * packet received from the network). Only local advertisements may lead to probes of loopback.
 */
export function isLocalOrigin(address: string | undefined, localAddresses = localInterfaceAddresses()): boolean {
  return address === undefined || isLoopbackIpv4(address) || localAddresses.has(address);
}

interface AdvertisedNode {
  FULL_PATH: string;
  ACCESS: number;
  CONTENTS?: Record<string, AdvertisedNode>;
  TYPE?: string;
}
const node = (path: string, access: number, contents?: Record<string, AdvertisedNode>, type?: string): AdvertisedNode => ({
  FULL_PATH: path, ACCESS: access, ...(contents && { CONTENTS: contents }), ...(type && { TYPE: type }),
});
const avatarNode = node('/avatar', 2, {
  change: node('/avatar/change', 2, undefined, 's'),
  name: node('/avatar/name', 2, undefined, 's'),
  parameters: node('/avatar/parameters', 2, {}),
});
// VRChat only sends an OSC subtree to services that advertise it, so camera, dolly and
// VR system pose output are requested here alongside the avatar tree.
const posePart = (part: string) => node(`/tracking/vrsystem/${part}`, 2, {
  pose: node(`/tracking/vrsystem/${part}/pose`, 2, undefined, 'ffffff'),
});
const trackingNode = node('/tracking', 2, {
  vrsystem: node('/tracking/vrsystem', 2, {
    head: posePart('head'), leftwrist: posePart('leftwrist'), rightwrist: posePart('rightwrist'),
  }),
});
const rootNode = node('/', 0, {
  avatar: avatarNode, usercamera: node('/usercamera', 2, {}), dolly: node('/dolly', 2, {}), tracking: trackingNode,
});
function indexNodes(item: AdvertisedNode, index = new Map<string, AdvertisedNode>()): Map<string, AdvertisedNode> {
  index.set(item.FULL_PATH, item);
  for (const child of Object.values(item.CONTENTS ?? {})) indexNodes(child, index);
  return index;
}
const queryNodes = indexNodes(rootNode);

export interface OscQueryPeer {
  baseUrl: string;
  oscHost: string;
  oscPort: number;
}

interface OscQueryOptions {
  listenHost: string;
  udpPort: number;
  httpPort: number;
  oscSendPort: number;
  /**
   * Allow OSCQuery peers advertised on LAN IPv4 addresses. Off by default: only IPv4 loopback
   * peers are probed and only a loopback OSC_IP is accepted, so mDNS on the local network cannot
   * redirect HTTP probes or outgoing OSC traffic.
   */
  allowLan?: boolean;
}

interface DiscoveryBrowser {
  bonjour: Bonjour;
  browser: Bonjour.Browser;
}

export class OscQueryService {
  private readonly name = `VRChat-MCP-OSC-${randomUUID().slice(0, 8)}`;
  private readonly abort = new AbortController();
  private server?: Server;
  private readonly discovery: DiscoveryBrowser[] = [];
  private timer?: NodeJS.Timeout;
  private starting?: Promise<number>;
  private stopping?: Promise<void>;
  private checking?: Promise<void>;
  private recheck = false;
  private peer?: OscQueryPeer;

  constructor(private readonly options: OscQueryOptions,
    private readonly onDiscovery: (peer: OscQueryPeer | null) => void = () => {}) {}

  start(): Promise<number> {
    this.abort.signal.throwIfAborted();
    return this.starting ??= this.listen();
  }

  private async listen(): Promise<number> {
    const { listenHost, udpPort, httpPort } = this.options;
    const httpHost = listenHost === 'localhost' ? '127.0.0.1' : listenHost;
    const oscIp = httpHost === '0.0.0.0' ? '127.0.0.1' : httpHost;
    const server = this.server = createServer((request, response) => {
      let url: URL;
      try { url = new URL(request.url ?? '/', 'http://localhost'); }
      catch {
        response.writeHead(400).end();
        return;
      }
      const payload = url.searchParams.has('HOST_INFO') && url.pathname === '/' ? {
        NAME: this.name, OSC_IP: oscIp, OSC_PORT: udpPort, OSC_TRANSPORT: 'UDP',
        EXTENSIONS: { ACCESS: true, VALUE: true, RANGE: true },
      } : queryNodes.get(url.pathname);
      const status = request.method !== 'GET' ? 405 : payload ? 200 : 404;
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(status === 200 ? payload : { error: status === 404 ? 'Not found' : 'Method not allowed' }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(httpPort, httpHost, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', () => logger.warn('OSCQuery HTTP server error'));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Could not find the OSCQuery HTTP port.');
    if (this.abort.signal.aborted) return address.port;

    const bonjour = this.browse();
    for (const [type, protocol, port] of [['oscjson', 'tcp', address.port], ['osc', 'udp', udpPort]] as const) {
      bonjour.publish({ name: this.name, type, protocol, port, probe: false, disableIPv6: true });
    }
    if (process.platform === 'win32') {
      // A Windows service can receive loopback DNS traffic before a wildcard socket does.
      this.browse({ bind: '127.0.0.1', interface: '127.0.0.1' });
    }
    this.timer = setInterval(() => {
      for (const { browser } of this.discovery) browser.expire();
      void this.refreshDiscovery();
    }, 5000);
    this.timer.unref();
    return address.port;
  }

  private browse(options?: Partial<Bonjour.ServiceConfig> & { bind: string; interface: string }): Bonjour {
    const bonjour = new Bonjour(options, () => logger.warn('OSCQuery mDNS error'));
    const browser = bonjour.find({ type: 'oscjson', protocol: 'tcp' });
    this.discovery.push({ bonjour, browser });
    const update = () => { void this.scheduleCheck(); };
    browser.on('up', update).on('down', update).on('srv-update', update);
    return bonjour;
  }

  refreshDiscovery(): Promise<void> {
    for (const { browser } of this.discovery) browser.update();
    return this.scheduleCheck();
  }

  private scheduleCheck(): Promise<void> {
    if (this.abort.signal.aborted) return Promise.resolve();
    if (this.checking) {
      this.recheck = true;
      return this.checking;
    }
    this.checking = this.checkPeer().catch(() => logger.debug('OSCQuery discovery failed')).finally(() => {
      this.checking = undefined;
      if (this.recheck) {
        this.recheck = false;
        return this.scheduleCheck();
      }
    });
    return this.checking;
  }

  private async checkPeer(): Promise<void> {
    const services = new Map<string, Bonjour.Service>();
    for (const { browser } of this.discovery) {
      for (const service of browser.services) {
        if (service.name.startsWith('VRChat-Client-')) services.set(service.fqdn, service);
      }
    }
    const allowLan = this.options.allowLan === true;
    const allowedHost = allowLan ? isAllowedLanIpv4 : isLoopbackIpv4;
    const localAddresses = localInterfaceAddresses();
    for (const service of services.values()) {
      if (this.abort.signal.aborted) return;
      if (!isValidPort(service.port)) continue;
      // A remote mDNS advertisement must never steer HTTP probes at this machine's loopback services.
      const localOrigin = isLocalOrigin(service.referer?.address, localAddresses);
      // Only IPv4 literals are probed; advertised DNS hostnames (service.host) are never resolved.
      const advertised = [...(service.addresses ?? []), service.referer?.address]
        .filter(allowedHost).filter(host => localOrigin || !isLoopbackIpv4(host));
      const hosts = new Set(localOrigin ? [...advertised, '127.0.0.1'] : advertised);
      for (const host of hosts) {
        const baseUrl = `http://${host}:${service.port}`;
        try {
          const info = asRecord(await fetchJson(new URL('/?HOST_INFO', baseUrl), maxHostInfoBytes, this.abort.signal));
          if (!info || (!('OSC_PORT' in info) && !('NAME' in info))) continue;
          const oscPort = isValidPort(info.OSC_PORT) ? info.OSC_PORT : this.options.oscSendPort;
          if (!isValidPort(oscPort)) {
            logger.debug('Ignoring OSCQuery peer without a usable OSC port');
            continue;
          }
          let oscHost = host;
          const oscIp = info.OSC_IP;
          if (oscIp !== undefined) {
            // Never redirect UDP away from the host that answered (LAN) or off loopback (default).
            const trusted = typeof oscIp === 'string' && (allowLan ? oscIp === host : isLoopbackIpv4(oscIp));
            if (!trusted) {
              logger.debug('Ignoring OSCQuery peer with an untrusted OSC_IP');
              continue;
            }
            oscHost = oscIp;
          }
          this.setPeer({ baseUrl, oscHost, oscPort });
          return;
        } catch {
          if (this.abort.signal.aborted) return;
        }
      }
    }
    this.setPeer(undefined);
  }

  private setPeer(peer: OscQueryPeer | undefined): void {
    if (peer?.baseUrl === this.peer?.baseUrl && peer?.oscHost === this.peer?.oscHost && peer?.oscPort === this.peer?.oscPort) return;
    this.peer = peer;
    this.onDiscovery(peer ?? null);
  }

  stop(): Promise<void> {
    this.abort.abort();
    return this.stopping ??= this.close();
  }

  private async close(): Promise<void> {
    await this.starting?.catch(() => undefined);
    clearInterval(this.timer);
    const server = this.server;
    const discovery = this.discovery.splice(0).map(({ browser, bonjour }) => {
      browser.stop();
      browser.removeAllListeners();
      return new Promise<void>(resolve => bonjour.unpublishAll(() => bonjour.destroy(resolve)));
    });
    await Promise.all([
      this.checking,
      server?.listening ? new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      }) : undefined,
      ...discovery,
    ]);
  }
}
