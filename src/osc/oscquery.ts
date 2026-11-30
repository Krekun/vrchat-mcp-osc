import { createServer, type Server } from 'node:http';
import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import Bonjour from 'bonjour-service';
import { logger } from '../utils/logger.js';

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
}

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

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function readScalar(value: unknown): OscScalar {
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

export function parseOscQueryTree(rootNode: unknown): OscQuerySnapshot {
  if (!asRecord(rootNode)) throw new Error('Invalid OSCQuery root node.');
  const snapshot: OscQuerySnapshot = { avatarId: null, avatarName: null, parameters: new Map(), cameraParameters: new Map() };
  const pending = [{ value: rootNode, path: '/' }];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const entry = pending.pop();
    if (!entry) break;
    const node = asRecord(entry.value);
    if (!node || seen.has(node)) continue;
    seen.add(node);
    const address = typeof node.FULL_PATH === 'string' && node.FULL_PATH.startsWith('/') ? node.FULL_PATH : entry.path;
    const values = Array.isArray(node.VALUE) ? node.VALUE.map(readScalar) : [];
    const first = values[0];
    if (address === '/avatar/change' && typeof first === 'string') snapshot.avatarId = first;
    if (address === '/avatar/name' && typeof first === 'string') snapshot.avatarName = first;
    const isAvatarParameter = address.startsWith(avatarParameterPrefix) && address.length > avatarParameterPrefix.length;
    if ((isAvatarParameter || isCameraAddress(address)) && (typeof node.TYPE === 'string' || Array.isArray(node.VALUE))) {
      const oscType = typeof node.TYPE === 'string' ? node.TYPE.replace(/^,/, '') : null;
      const type = parameterType(oscType);
      const name = isAvatarParameter ? address.slice(avatarParameterPrefix.length) : address.slice(address.lastIndexOf('/') + 1);
      const range: unknown[] | null = Array.isArray(node.RANGE) ? node.RANGE : null;
      const value = type === 'Bool' && (first === 0 || first === 1) ? Boolean(first) : values.length > 1 ? values : first ?? null;
      const parameter = { name, address, type, value, writable: node.ACCESS === 2 || node.ACCESS === 3, range };
      if (isAvatarParameter) snapshot.parameters.set(name, parameter);
      else snapshot.cameraParameters.set(address, { ...parameter, oscType });
    }
    for (const [name, value] of Object.entries(asRecord(node.CONTENTS) ?? {})) {
      pending.push({ value, path: `${address.replace(/\/$/, '')}/${name}` });
    }
  }
  return snapshot;
}

async function fetchJson(url: URL, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(1500);
  const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`OSCQuery returned HTTP ${response.status}.`);
  }
  return response.json();
}

export async function fetchOscQuerySnapshot(baseUrl: string | URL, signal?: AbortSignal): Promise<OscQuerySnapshot> {
  return parseOscQueryTree(await fetchJson(new URL('/', baseUrl), signal));
}

const node = (path: string, access: number, contents?: Record<string, unknown>, type?: string) => ({
  FULL_PATH: path, ACCESS: access, ...(contents && { CONTENTS: contents }), ...(type && { TYPE: type }),
});
const avatarNodes = {
  change: node('/avatar/change', 2, undefined, 's'),
  name: node('/avatar/name', 2, undefined, 's'),
  parameters: node('/avatar/parameters', 2, {}),
};
const avatarNode = node('/avatar', 2, avatarNodes);
const queryNodes = new Map<string, object>([
  ['/', node('/', 0, { avatar: avatarNode })], ['/avatar', avatarNode],
  ...Object.values(avatarNodes).map(item => [item.FULL_PATH, item] as const),
]);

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
    for (const service of services.values()) {
      if (this.abort.signal.aborted) return;
      const hosts = new Set([...(service.addresses ?? []), service.referer?.address, '127.0.0.1', service.host]);
      for (const host of hosts) {
        if (!host || (isIP(host) !== 4 && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?$/i.test(host))) continue;
        const baseUrl = `http://${host}:${service.port}`;
        try {
          const info = asRecord(await fetchJson(new URL('/?HOST_INFO', baseUrl), this.abort.signal));
          if (!info || (!('OSC_PORT' in info) && !('NAME' in info))) continue;
          const oscPort = typeof info.OSC_PORT === 'number' && Number.isInteger(info.OSC_PORT) &&
            info.OSC_PORT > 0 && info.OSC_PORT <= 65535 ? info.OSC_PORT : this.options.oscSendPort;
          const oscHost = typeof info.OSC_IP === 'string' && isIP(info.OSC_IP) === 4 && info.OSC_IP !== '0.0.0.0' ?
            info.OSC_IP : host;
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
