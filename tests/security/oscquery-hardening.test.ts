import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  OscQueryService, fetchJson, fetchOscQuerySnapshot, isAllowedLanIpv4, isLocalOrigin, isLoopbackIpv4, maxHostInfoBytes,
  maxPathLength, maxTotalPathBytes, maxTreeBytes, parseOscQueryTree, type OscQueryPeer,
} from '../../src/osc/oscquery.js';

const discovery = vi.hoisted(() => ({ services: [] as Record<string, unknown>[] }));
/** This machine's interfaces as seen by the code under test: loopback plus LAN address 192.168.1.10. */
const localMachine = vi.hoisted(() => ({
  reads: 0,
  interfaces: {
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }, { address: '::1', family: 'IPv6', internal: true }],
    eth0: [{ address: '192.168.1.10', family: 'IPv4', internal: false }],
  },
}));

vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  const networkInterfaces = () => {
    localMachine.reads++;
    return localMachine.interfaces;
  };
  return { ...actual, default: { ...actual, networkInterfaces }, networkInterfaces };
});

vi.mock('bonjour-service', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    default: class {
      publish() {}
      find() {
        return Object.assign(new EventEmitter(), { services: discovery.services, update() {}, stop() {}, expire() {} });
      }
      unpublishAll(done: () => void) { done(); }
      destroy(done: () => void) { done(); }
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

type Route = () => Response;
const json = (body: unknown): Route => () => Response.json(body);
const hostInfo = (info: Record<string, unknown> = {}): Route =>
  json({ NAME: 'VRChat-Client-Test', OSC_PORT: 9000, OSC_TRANSPORT: 'UDP', ...info });
const probe = (host: string, port = 9100) => `http://${host}:${port}/?HOST_INFO`;
const encoder = new TextEncoder();

function mockFetch(routes: Record<string, Route>) {
  const calls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    const route = routes[url];
    if (!route) throw new TypeError('fetch failed');
    return route();
  });
  return calls;
}

function vrchatService(fields: Record<string, unknown>) {
  return { name: 'VRChat-Client-ABCDEF', fqdn: 'VRChat-Client-ABCDEF._oscjson._tcp.local', port: 9100, ...fields };
}

async function discover(services: Record<string, unknown>[], routes: Record<string, Route>, allowLan?: boolean,
  oscSendPort = 9000) {
  discovery.services.splice(0, discovery.services.length, ...services);
  const calls = mockFetch(routes);
  const peers: (OscQueryPeer | null)[] = [];
  const query = new OscQueryService({ listenHost: '127.0.0.1', udpPort: 9001, httpPort: 0, oscSendPort, allowLan },
    peer => peers.push(peer));
  onTestFinished(() => query.stop());
  await query.start();
  await query.refreshDiscovery();
  // Only HOST_INFO probes are interesting; the service never fetches anything else during discovery.
  return { calls: [...new Set(calls)], peer: peers.at(-1) ?? null };
}

/** A streamed body that records how much of it was pulled and whether it was cancelled. */
function trackedBody(chunks: number, chunkBytes: number) {
  const state = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled >= chunks) return controller.close();
      state.pulled++;
      controller.enqueue(new Uint8Array(chunkBytes).fill(0x20));
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  return { state, stream };
}

function paddedJson(totalBytes: number, extra: Record<string, unknown> = {}) {
  const base = JSON.stringify({ ...extra, PAD: '' });
  return JSON.stringify({ ...extra, PAD: 'x'.repeat(totalBytes - base.length) });
}

describe('SEC-01 OSCQuery discovery trust boundary (default: loopback only)', () => {
  it('discovers a loopback peer and keeps OSC on loopback', async () => {
    const { calls, peer } = await discover([vrchatService({ addresses: ['127.0.0.1'] })],
      { [probe('127.0.0.1')]: hostInfo({ OSC_IP: '127.0.0.1', OSC_PORT: 9010 }) });
    expect(peer).toEqual({ baseUrl: 'http://127.0.0.1:9100', oscHost: '127.0.0.1', oscPort: 9010 });
    expect(calls).toEqual([probe('127.0.0.1')]);
  });

  it('uses the probed loopback host when OSC_IP is absent and accepts other 127/8 addresses', async () => {
    const absent = await discover([vrchatService({ addresses: ['127.0.0.2'] })],
      { [probe('127.0.0.2')]: hostInfo() });
    expect(absent.peer).toEqual({ baseUrl: 'http://127.0.0.2:9100', oscHost: '127.0.0.2', oscPort: 9000 });
    vi.restoreAllMocks();
    const other = await discover([vrchatService({ addresses: ['127.0.0.1'] })],
      { [probe('127.0.0.1')]: hostInfo({ OSC_IP: '127.0.0.5' }) });
    expect(other.peer).toMatchObject({ oscHost: '127.0.0.5' });
  });

  it('never probes LAN, link-local, IPv6 or DNS-hostname candidates advertised over mDNS', async () => {
    const lan = ['192.168.1.50', '10.0.0.5', '172.16.0.9', '169.254.10.20', 'fe80::1', '::1', '8.8.8.8'];
    const routes = Object.fromEntries(lan.map(host => [probe(host), hostInfo({ OSC_IP: host })]));
    routes['http://attacker.local:9100/?HOST_INFO'] = hostInfo({ OSC_IP: '127.0.0.1' });
    routes['http://localhost:9100/?HOST_INFO'] = hostInfo({ OSC_IP: '127.0.0.1' });
    // The advertisement comes from this machine's own LAN address, so only the loopback fallback is probed.
    const { calls, peer } = await discover([vrchatService({
      addresses: lan, referer: { address: '192.168.1.10' }, host: 'attacker.local',
    }), vrchatService({ fqdn: 'second._oscjson._tcp.local', addresses: ['localhost'], host: 'localhost' })], routes);
    expect(peer).toBeNull();
    expect(calls).toEqual([probe('127.0.0.1')]);
  });

  it('discovers a local VRChat that advertises only its LAN address from this machine', async () => {
    const { calls, peer } = await discover([vrchatService({
      addresses: ['192.168.1.10'], referer: { address: '192.168.1.10' },
    })], { [probe('127.0.0.1')]: hostInfo({ OSC_IP: '127.0.0.1' }) });
    expect(calls).toEqual([probe('127.0.0.1')]);
    expect(peer).toEqual({ baseUrl: 'http://127.0.0.1:9100', oscHost: '127.0.0.1', oscPort: 9000 });
  });

  it('never lets a remote mDNS advertisement trigger loopback probes', async () => {
    const routes = { [probe('127.0.0.1')]: hostInfo({ OSC_IP: '127.0.0.1' }), [probe('127.0.0.2')]: hostInfo() };
    const { calls, peer } = await discover([vrchatService({
      addresses: ['127.0.0.2', '127.0.0.1', '192.168.1.77'], referer: { address: '192.168.1.77' }, port: 8080,
    })], { ...routes, [probe('127.0.0.1', 8080)]: hostInfo(), [probe('127.0.0.2', 8080)]: hostInfo() });
    expect(calls).toEqual([]);
    expect(peer).toBeNull();
  });

  it.each([
    ['a LAN address', '192.168.1.50'],
    ['the unspecified address', '0.0.0.0'],
    ['a public address', '8.8.8.8'],
    ['a link-local address', '169.254.1.1'],
    ['a DNS hostname', 'attacker.example'],
    ['localhost by name', 'localhost'],
    ['a shorthand IPv4 literal', '127.1'],
    ['IPv6 loopback', '::1'],
    ['an empty string', ''],
    ['a number', 2130706433],
    ['null', null],
    ['an array', ['127.0.0.1']],
  ])('rejects a loopback peer whose HOST_INFO OSC_IP is %s instead of redirecting UDP', async (_label, oscIp) => {
    const { calls, peer } = await discover([vrchatService({ addresses: ['127.0.0.1'] })],
      { [probe('127.0.0.1')]: hostInfo({ OSC_IP: oscIp }) });
    expect(calls).toEqual([probe('127.0.0.1')]);
    expect(peer).toBeNull();
  });

  it('falls through to a later trustworthy loopback candidate after rejecting a spoofed OSC_IP', async () => {
    const { peer } = await discover([vrchatService({ addresses: ['127.0.0.2'] })], {
      [probe('127.0.0.2')]: hostInfo({ OSC_IP: '192.168.1.50' }),
      [probe('127.0.0.1')]: hostInfo({ OSC_IP: '127.0.0.1' }),
    });
    expect(peer).toEqual({ baseUrl: 'http://127.0.0.1:9100', oscHost: '127.0.0.1', oscPort: 9000 });
  });

  it.each([0, -1, 65536, 1.5, Number.NaN, '9100', undefined])('skips services advertising invalid port %s', async port => {
    const { calls, peer } = await discover([vrchatService({ addresses: ['127.0.0.1'], port })], {});
    expect(calls).toEqual([]);
    expect(peer).toBeNull();
  });

  it.each([undefined, 0, -1, 65536, 1.5, '9000', null])(
    'falls back to the configured send port when OSC_PORT is %s, and rejects the peer if that is 0', async oscPort => {
      const routes = { [probe('127.0.0.1')]: hostInfo({ OSC_IP: '127.0.0.1', OSC_PORT: oscPort }) };
      const fallback = await discover([vrchatService({ addresses: ['127.0.0.1'] })], routes, false, 9123);
      expect(fallback.peer).toMatchObject({ oscPort: 9123 });
      vi.restoreAllMocks();
      const zero = await discover([vrchatService({ addresses: ['127.0.0.1'] })], routes, false, 0);
      expect(zero.peer).toBeNull();
    },
  );

  it('reads the local interface list once per discovery scan', async () => {
    const before = localMachine.reads;
    await discover([1, 2, 3].map(index => vrchatService({
      fqdn: `s${index}._oscjson._tcp.local`, addresses: [`192.168.1.${index}`], referer: { address: `192.168.1.${index}` },
    })), {});
    expect(localMachine.reads - before).toBe(1);
  });

  it('classifies mDNS packet origins as local only for loopback or this machine\'s interfaces', () => {
    for (const address of [undefined, '127.0.0.1', '127.0.0.9', '192.168.1.10', '::1']) expect(isLocalOrigin(address)).toBe(true);
    for (const address of ['192.168.1.77', '10.0.0.1', '0.0.0.0', '', 'localhost']) expect(isLocalOrigin(address)).toBe(false);
  });

  it('ignores services that do not belong to a VRChat client', async () => {
    const { calls } = await discover([vrchatService({ name: 'Other-App', addresses: ['127.0.0.1'] })], {});
    expect(calls).toEqual([]);
  });
});

describe('SEC-01 OSCQuery discovery with --allow-lan-oscquery', () => {
  it('accepts a LAN peer whose OSC_IP is its own advertised address', async () => {
    const { calls, peer } = await discover([vrchatService({ addresses: ['192.168.1.50'] })],
      { [probe('192.168.1.50')]: hostInfo({ OSC_IP: '192.168.1.50' }) }, true);
    expect(peer).toEqual({ baseUrl: 'http://192.168.1.50:9100', oscHost: '192.168.1.50', oscPort: 9000 });
    expect(calls).toEqual([probe('192.168.1.50')]);
  });

  it('uses the probed LAN host when OSC_IP is absent', async () => {
    const absent = await discover([vrchatService({ addresses: ['10.0.0.5'] })],
      { [probe('10.0.0.5')]: hostInfo() }, true);
    expect(absent.peer).toMatchObject({ baseUrl: 'http://10.0.0.5:9100', oscHost: '10.0.0.5' });
  });

  it('pins OSC_IP to the host that answered, even if it names another advertised address', async () => {
    const { calls, peer } = await discover([vrchatService({
      addresses: ['192.168.1.50', '192.168.1.61'], referer: { address: '192.168.1.60' },
    })], {
      [probe('192.168.1.50')]: hostInfo({ OSC_IP: '192.168.1.60' }),
      [probe('192.168.1.61')]: hostInfo({ OSC_IP: '192.168.1.50' }),
      [probe('192.168.1.60')]: hostInfo({ OSC_IP: '192.168.1.60' }),
    }, true);
    // .50 and .61 point UDP elsewhere and are rejected; the referer answers for itself and is accepted.
    expect(calls).toEqual([probe('192.168.1.50'), probe('192.168.1.61'), probe('192.168.1.60')]);
    expect(peer).toEqual({ baseUrl: 'http://192.168.1.60:9100', oscHost: '192.168.1.60', oscPort: 9000 });
  });

  it('does not probe loopback for a remote LAN advertisement', async () => {
    const { calls, peer } = await discover([vrchatService({
      addresses: ['127.0.0.1', '192.168.1.50'], referer: { address: '192.168.1.50' },
    })], { [probe('127.0.0.1')]: hostInfo({ OSC_IP: '127.0.0.1' }) }, true);
    expect(calls).toEqual([probe('192.168.1.50')]);
    expect(peer).toBeNull();
  });

  it('still discovers a loopback peer', async () => {
    const { peer } = await discover([vrchatService({ addresses: ['127.0.0.1'] })],
      { [probe('127.0.0.1')]: hostInfo({ OSC_IP: '127.0.0.1' }) }, true);
    expect(peer).toMatchObject({ oscHost: '127.0.0.1' });
  });

  it.each([
    ['a third-party LAN address', '192.168.1.99'],
    ['a public address', '8.8.8.8'],
    ['loopback while a LAN host answered', '127.0.0.1'],
    ['an address advertised by mDNS but not the answering host', '192.168.1.51'],
    ['a link-local address', '169.254.1.1'],
    ['the unspecified address', '0.0.0.0'],
    ['a DNS hostname', 'attacker.example'],
    ['a number', 3232235826],
    ['null', null],
  ])('rejects a LAN peer whose OSC_IP is %s', async (_label, oscIp) => {
    const { calls, peer } = await discover([vrchatService({ addresses: ['192.168.1.50', '192.168.1.51'] })],
      { [probe('192.168.1.50')]: hostInfo({ OSC_IP: oscIp }) }, true);
    expect(calls).toEqual([probe('192.168.1.50'), probe('192.168.1.51'), probe('127.0.0.1')]);
    expect(peer).toBeNull();
  });

  it('never probes link-local, multicast, broadcast, unspecified, IPv6 or hostname candidates', async () => {
    const rejected = ['169.254.10.20', '224.0.0.251', '239.255.255.250', '255.255.255.255', '0.0.0.0', '0.1.2.3',
      '240.0.0.1', '8.8.8.8', '172.32.0.1', '100.128.0.1', 'fe80::1', 'localhost'];
    const routes = Object.fromEntries(rejected.map(host => [probe(host), hostInfo({ OSC_IP: host })]));
    routes['http://attacker.local:9100/?HOST_INFO'] = hostInfo();
    routes[probe('10.0.0.1')] = hostInfo({ OSC_IP: '169.254.10.20' });
    const { calls, peer } = await discover([vrchatService({
      addresses: [...rejected, '10.0.0.1'], referer: { address: '224.0.0.251' }, host: 'attacker.local',
    })], routes, true);
    // The multicast referer is not this machine, so loopback is not probed either.
    expect(calls).toEqual([probe('10.0.0.1')]);
    // The link-local OSC_IP is not the answering host, so the peer is rejected.
    expect(peer).toBeNull();
  });

  it('classifies LAN and loopback IPv4 literals strictly', () => {
    for (const host of ['10.0.0.1', '172.16.5.4', '172.31.255.254', '192.168.1.50', '127.0.0.1', '100.64.0.1',
      '100.127.255.254']) {
      expect(isAllowedLanIpv4(host)).toBe(true);
    }
    for (const host of ['8.8.8.8', '1.1.1.1', '223.255.255.255', '11.0.0.1', '172.15.0.1', '172.32.0.1', '192.169.0.1',
      '100.63.255.255', '100.128.0.1', '0.0.0.0', '0.0.0.1', '169.254.0.1', '224.0.0.1', '239.1.2.3', '240.0.0.1', '255.255.255.255',
      'fe80::1', '::1', 'localhost', 'attacker.local', '', '192.168.1', 42, null, undefined]) {
      expect(isAllowedLanIpv4(host)).toBe(false);
    }
    for (const host of ['127.0.0.1', '127.255.255.254']) expect(isLoopbackIpv4(host)).toBe(true);
    for (const host of ['localhost', '::1', '127.1', '128.0.0.1', '0.0.0.0', 2130706433]) expect(isLoopbackIpv4(host)).toBe(false);
  });
});

describe('SEC-05 OSCQuery response size limits', () => {
  it('uses the documented limits', () => {
    expect(maxHostInfoBytes).toBe(64 * 1024);
    expect(maxTreeBytes).toBe(2 * 1024 * 1024);
  });

  it('rejects an oversized declared Content-Length without reading the body', async () => {
    const { state, stream } = trackedBody(1000, 1024);
    mockFetch({ 'http://127.0.0.1:9100/': () => new Response(stream, {
      headers: { 'Content-Length': String(maxTreeBytes + 1), 'Content-Type': 'application/json' },
    }) });
    await expect(fetchJson(new URL('http://127.0.0.1:9100/'))).rejects.toThrow('OSCQuery response exceeded the maximum size.');
    expect(state.pulled).toBe(0);
    expect(state.cancelled).toBe(true);
  });

  it('stops streaming and cancels an undeclared oversized body as soon as the limit is crossed', async () => {
    const chunkBytes = 64 * 1024;
    const { state, stream } = trackedBody(1000, chunkBytes);
    mockFetch({ 'http://127.0.0.1:9100/?HOST_INFO': () => new Response(stream) });
    await expect(fetchJson(new URL('http://127.0.0.1:9100/?HOST_INFO'), maxHostInfoBytes))
      .rejects.toThrow('OSCQuery response exceeded the maximum size.');
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThanOrEqual(maxHostInfoBytes / chunkBytes + 2);
  });

  it('does not trust an understated Content-Length', async () => {
    const { state, stream } = trackedBody(100, 1024);
    mockFetch({ 'http://127.0.0.1:9100/?HOST_INFO': () => new Response(stream, { headers: { 'Content-Length': '2' } }) });
    await expect(fetchJson(new URL('http://127.0.0.1:9100/?HOST_INFO'), maxHostInfoBytes)).rejects.toThrow(/maximum size/);
    expect(state.cancelled).toBe(true);
  });

  it('accepts bodies exactly at the limit, decodes UTF-8 and handles empty bodies', async () => {
    const fitting = paddedJson(maxHostInfoBytes - 16, { NAME: '視線 🙂' });
    const fittingBytes = encoder.encode(fitting).byteLength;
    expect(fittingBytes).toBeLessThanOrEqual(maxHostInfoBytes);
    mockFetch({
      'http://127.0.0.1:9100/fit': () => new Response(fitting, { headers: { 'Content-Length': String(fittingBytes) } }),
      'http://127.0.0.1:9100/empty': () => new Response(null),
      'http://127.0.0.1:9100/missing': () => new Response('', { status: 404 }),
    });
    await expect(fetchJson(new URL('http://127.0.0.1:9100/fit'), fittingBytes)).resolves.toMatchObject({ NAME: '視線 🙂' });
    await expect(fetchJson(new URL('http://127.0.0.1:9100/fit'), fittingBytes - 1)).rejects.toThrow(/maximum size/);
    await expect(fetchJson(new URL('http://127.0.0.1:9100/empty'))).rejects.toThrow(SyntaxError);
    await expect(fetchJson(new URL('http://127.0.0.1:9100/missing'))).rejects.toThrow('HTTP 404');
  });

  it.each([
    ['with Content-Length', true],
    ['without Content-Length', false],
  ])('rejects an oversized HOST_INFO during discovery %s', async (_label, declared) => {
    const body = paddedJson(maxHostInfoBytes + 1, { NAME: 'VRChat-Client-Test', OSC_IP: '127.0.0.1', OSC_PORT: 9000 });
    const { peer } = await discover([vrchatService({ addresses: ['127.0.0.1'] })], {
      [probe('127.0.0.1')]: () => declared
        ? new Response(body, { headers: { 'Content-Length': String(Buffer.byteLength(body)) } })
        : new Response(new Blob([body]).stream()),
    });
    expect(peer).toBeNull();
  });

  it('accepts a HOST_INFO of exactly 64 KiB during discovery', async () => {
    const body = paddedJson(maxHostInfoBytes, { NAME: 'VRChat-Client-Test', OSC_IP: '127.0.0.1', OSC_PORT: 9000 });
    const { peer } = await discover([vrchatService({ addresses: ['127.0.0.1'] })],
      { [probe('127.0.0.1')]: () => new Response(new Blob([body]).stream()) });
    expect(peer).toMatchObject({ oscHost: '127.0.0.1' });
  });

  describe('over real HTTP', () => {
    async function serve(handler: (response: ServerResponse) => void) {
      const server = createServer((_request, response) => {
        response.on('error', () => {});
        handler(response);
      });
      server.on('clientError', () => {});
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      onTestFinished(() => new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      }));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    it('rejects an oversized tree declared with Content-Length', async () => {
      const body = Buffer.from(paddedJson(maxTreeBytes + 1, { CONTENTS: {} }));
      const baseUrl = await serve(response => {
        response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.byteLength });
        response.end(body);
      });
      await expect(fetchOscQuerySnapshot(baseUrl)).rejects.toThrow('OSCQuery response exceeded the maximum size.');
    });

    it('rejects an oversized chunked tree without Content-Length', async () => {
      let written = 0;
      const baseUrl = await serve(response => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        const chunk = Buffer.alloc(64 * 1024, 0x20);
        const write = () => {
          while (!response.destroyed && written < 3 * maxTreeBytes) {
            written += chunk.byteLength;
            if (!response.write(chunk)) return void response.once('drain', write);
          }
          response.end();
        };
        write();
      });
      await expect(fetchOscQuerySnapshot(baseUrl)).rejects.toThrow('OSCQuery response exceeded the maximum size.');
    });

    it('still parses a normal tree within the limits', async () => {
      const tree = JSON.stringify({ CONTENTS: { avatar: { CONTENTS: { change: { TYPE: 's', VALUE: ['avtr_ok'] } } } } });
      const baseUrl = await serve(response => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write(tree.slice(0, 10));
        response.end(tree.slice(10));
      });
      await expect(fetchOscQuerySnapshot(baseUrl)).resolves.toMatchObject({ avatarId: 'avtr_ok' });
    });
  });
});

describe('SEC-05 OSCQuery tree path budget (UTF-8 bytes, charged before queueing)', () => {
  const prefix = '/avatar/parameters/';
  const kanji = (count: number) => '視'.repeat(count); // 3 UTF-8 bytes, 1 UTF-16 code unit each

  it('measures single addresses in UTF-8 bytes, not UTF-16 code units', () => {
    const fits = kanji(Math.floor((maxPathLength - prefix.length) / 3));
    const over = kanji(Math.ceil((maxPathLength - prefix.length + 1) / 3));
    expect((prefix + over).length).toBeLessThan(maxPathLength);
    expect(Buffer.byteLength(prefix + over)).toBeGreaterThan(maxPathLength);
    expect(parseOscQueryTree({ CONTENTS: { a: { FULL_PATH: prefix + fits, TYPE: 'f', VALUE: [1] } } }).parameters.has(fits))
      .toBe(true);
    expect(() => parseOscQueryTree({ CONTENTS: { a: { FULL_PATH: prefix + over, TYPE: 'f', VALUE: [1] } } }))
      .toThrow(/path exceeded 512 bytes/);
    expect(() => parseOscQueryTree({ CONTENTS: { avatar: { CONTENTS: { parameters: { CONTENTS: {
      [over]: { TYPE: 'f', VALUE: [1] },
    } } } } } })).toThrow(/path exceeded 512 bytes/);
  });

  it('charges the cumulative budget in UTF-8 bytes', () => {
    // 600 children whose 160-character names are 480 UTF-8 bytes: ~98K code units but ~290 KB of UTF-8.
    const children = Object.fromEntries(Array.from({ length: 600 }, (_, index) =>
      [`${index.toString(36).padStart(2, '0')}${kanji(158)}`, { TYPE: 'f', VALUE: [0] }]));
    const tree = { CONTENTS: { a: { CONTENTS: children } } };
    const codeUnits = Object.keys(children).reduce((sum, name) => sum + name.length + 3, 0);
    expect(codeUnits).toBeLessThan(maxTotalPathBytes);
    expect(() => parseOscQueryTree(tree)).toThrow(/paths exceeded 262144 bytes in total/);
  });

  it('charges queued child paths before they are visited, including malformed children', () => {
    // None of these children is ever visited (null), yet building their ~490 byte paths must be paid for.
    const names = Array.from({ length: 600 }, (_, index) => `${index}`.padEnd(480, 'k'));
    expect(() => parseOscQueryTree({ CONTENTS: { a: { CONTENTS: Object.fromEntries(names.map(name => [name, null])) } } }))
      .toThrow(/in total/);
    expect(() => parseOscQueryTree({ CONTENTS: { a: { CONTENTS: Object.fromEntries(names.map(name => [name, 42])) } } }))
      .toThrow(/in total/);
  });

  it('charges FULL_PATH overrides that are longer than the queued path', () => {
    const long = `${prefix}${kanji(150)}`;
    const tree = { CONTENTS: Object.fromEntries(Array.from({ length: 600 }, (_, index) =>
      [`c${index}`, { FULL_PATH: `${long}/${index}`, TYPE: 'f', VALUE: [0] }])) };
    expect(() => parseOscQueryTree(tree)).toThrow(/in total/);
    // Shorter overrides are not double-charged: the same shape with short paths parses.
    const short = { CONTENTS: Object.fromEntries(Array.from({ length: 600 }, (_, index) =>
      [`c${index}`, { FULL_PATH: `${prefix}p${index}`, TYPE: 'f', VALUE: [0] }])) };
    expect(parseOscQueryTree(short).parameters.size).toBe(600);
  });
});
