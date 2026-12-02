import { createSocket, type RemoteInfo } from 'node:dgram';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { defaultHttpTransportLimits, startHttpTransport, type HttpTransportLimits } from '../../src/mcp/transports.js';
import type { OscMessage } from '../../src/osc/codec.js';
import { loadLocalConfig, maxAvatarFileBytes, maxAvatarFiles, maxParametersPerAvatar } from '../../src/osc/local-config.js';
import { isAllowedOscSource, OscUdpTransport, type OscUdpOptions } from '../../src/osc/udp-transport.js';
import { maxCameraEntries, maxParameters, maxPendingWaits, maxScalarBytes, VrcState } from '../../src/state/vrc-state.js';
import { connectInMemory, createRuntime, tempDirectory, testConfig, writeAvatar } from '../helpers/fixtures.js';

const remote = (address: string): RemoteInfo => ({ address, family: 'IPv4', port: 54321, size: 0 });

async function startCountingHttp(limits: Partial<HttpTransportLimits>) {
  const runtime = createRuntime('--no-local-config');
  let created = 0;
  const http = await startHttpTransport(testConfig('--transport', 'http'), () => {
    created++;
    return runtime.createMcpServer();
  }, limits);
  onTestFinished(() => http.close());
  const endpoint = new URL('http://127.0.0.1:' + http.port + '/mcp');
  async function connect() {
    const client = new Client({ name: 'p1-hardening', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(endpoint);
    onTestFinished(() => client.close());
    await client.connect(transport, { timeout: 3000 });
    return { client, transport };
  }
  return { http, endpoint, connect, created: () => created };
}

function initializeRequest(endpoint: URL) {
  return fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }),
  });
}

describe('SEC-02 HTTP session and request budgets', () => {
  it('uses the documented default limits', () => {
    expect(defaultHttpTransportLimits).toMatchObject({
      maxSessions: 32, maxOpenSessions: 64, maxInFlightRequests: 64, maxSessionLifetimeMs: 4 * 60 * 60 * 1000,
    });
  });

  it('returns 503 without creating an MCP server once the session limit is reached', async () => {
    const server = await startCountingHttp({ maxSessions: 2 });
    await server.connect();
    await server.connect();
    expect(server.created()).toBe(2);
    const rejected = await initializeRequest(server.endpoint);
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toMatchObject({ error: { message: 'Too many MCP sessions.' } });
    expect(server.created()).toBe(2);
  });

  it('counts uninitialized MCP servers against the open-session limit', async () => {
    const server = await startCountingHttp({ maxOpenSessions: 1 });
    await server.connect();
    const rejected = await initializeRequest(server.endpoint);
    expect(rejected.status).toBe(503);
    await rejected.json();
    expect(server.created()).toBe(1);
  });

  it('returns 429 while the in-flight budget is used and releases it exactly once per request', async () => {
    const server = await startCountingHttp({ maxInFlightRequests: 1 });
    const base = 'http://127.0.0.1:' + server.http.port;
    // A POST whose body never finishes keeps one request in flight.
    const stalled = httpRequest(base + '/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    });
    stalled.on('error', () => {});
    stalled.write('{"jsonrpc":"2.0",');
    await vi.waitUntil(async () => {
      const probe = await fetch(base + '/mcp');
      await probe.body?.cancel();
      return probe.status === 429;
    }, { interval: 10, timeout: 2000 });
    const throttled = await fetch(base + '/mcp', { method: 'POST' });
    expect(throttled.status).toBe(429);
    expect(await throttled.json()).toMatchObject({ error: { message: 'Too many concurrent MCP requests.' } });
    // Health checks are not MCP requests and stay available.
    expect((await fetch(base + '/health')).status).toBe(200);

    stalled.destroy();
    await vi.waitUntil(async () => {
      const probe = await fetch(base + '/mcp');
      await probe.body?.cancel();
      return probe.status === 400;
    }, { interval: 10, timeout: 2000 });
    // Completed requests must not leak budget.
    for (let index = 0; index < 5; index++) {
      const response = await fetch(base + '/mcp');
      expect(response.status).toBe(400);
      await response.json();
    }
  });

  it('closes sessions after their hard lifetime even while a stream keeps them busy', async () => {
    const server = await startCountingHttp({ maxSessions: 1, maxSessionLifetimeMs: 200, reapIntervalMs: 25 });
    const initialized = await initializeRequest(server.endpoint);
    expect(initialized.status).toBe(200);
    const sessionId = initialized.headers.get('mcp-session-id')!;
    await initialized.text();
    expect(sessionId).toEqual(expect.any(String));
    // Keep a long-lived SSE stream open so the idle reaper alone would never close this session.
    const stream = await fetch(server.endpoint, {
      headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sessionId, 'Mcp-Protocol-Version': '2025-06-18' },
    });
    onTestFinished(() => stream.body?.cancel().catch(() => {}));
    expect(stream.status).toBe(200);
    await vi.waitUntil(async () => {
      const response = await fetch(server.endpoint, { headers: { 'Mcp-Session-Id': sessionId } });
      await response.body?.cancel();
      return response.status === 404;
    }, { interval: 25, timeout: 3000 });
    // The freed slot can be used by a new session.
    await server.connect();
    expect(server.created()).toBe(2);
  });
});

describe('SEC-03 OSC source filtering', () => {
  it('accepts only IPv4 loopback for a loopback receive host', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1']) {
      expect(isAllowedOscSource('127.0.0.1', host, ['127.0.0.1'])).toBe(true);
      expect(isAllowedOscSource('127.5.6.7', host, [])).toBe(true);
      expect(isAllowedOscSource('192.168.1.20', host, ['192.168.1.20'])).toBe(false);
      expect(isAllowedOscSource('::1', host, [])).toBe(false);
    }
  });

  it('accepts loopback and known VRChat hosts for a non-loopback receive host', () => {
    expect(isAllowedOscSource('127.0.0.1', '0.0.0.0', [])).toBe(true);
    expect(isAllowedOscSource('192.168.1.20', '0.0.0.0', ['192.168.1.20', '127.0.0.1'])).toBe(true);
    expect(isAllowedOscSource('192.168.1.21', '0.0.0.0', ['192.168.1.20', '127.0.0.1'])).toBe(false);
    expect(isAllowedOscSource('10.0.0.5', '192.168.1.10', ['vrchat.local'])).toBe(false);
  });

  it('wires the filter to the configured send host and the current OSCQuery peer', async () => {
    const runtime = createRuntime('--no-local-config', '--osc-receive-host', '0.0.0.0', '--osc-send-host', '192.168.1.20');
    const accept = (runtime as unknown as { udp: { options: OscUdpOptions } }).udp.options.acceptSource!;
    expect(accept(remote('127.0.0.1'))).toBe(true);
    expect(accept(remote('192.168.1.20'))).toBe(true);
    expect(accept(remote('192.168.1.77'))).toBe(false);
    await runtime.state.setOscQueryPeer({ baseUrl: 'http://127.0.0.1:1', oscHost: '192.168.1.77', oscPort: 9000 });
    expect(accept(remote('192.168.1.77'))).toBe(true);
    expect(accept(remote('192.168.1.78'))).toBe(false);

    const loopback = createRuntime('--no-local-config', '--osc-send-host', '192.168.1.20');
    const loopbackAccept = (loopback as unknown as { udp: { options: OscUdpOptions } }).udp.options.acceptSource!;
    expect(loopbackAccept(remote('127.0.0.1'))).toBe(true);
    expect(loopbackAccept(remote('192.168.1.20'))).toBe(false);
  });

  it('drops datagrams from rejected sources before decoding, regardless of source port', async () => {
    let allow = false;
    const received: OscMessage[] = [];
    const udp = new OscUdpTransport({
      oscReceiveHost: '127.0.0.1', oscReceivePort: 0, oscSendHost: '127.0.0.1', oscSendPort: 9,
      acceptSource: () => allow,
    }, message => received.push(message));
    onTestFinished(() => udp.stop());
    const port = await udp.start();
    const sender = createSocket('udp4');
    onTestFinished(() => new Promise<void>(resolve => sender.close(resolve)));
    await new Promise<void>(resolve => sender.bind(0, '127.0.0.1', resolve));
    const { encodeOscMessage } = await import('../../src/osc/codec.js');
    const send = (value: number) => new Promise<void>((resolve, reject) =>
      sender.send(encodeOscMessage('/avatar/parameters/X', [{ type: 'i', value }]), port, '127.0.0.1', error => error ? reject(error) : resolve()));
    await send(1);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(received).toEqual([]);
    allow = true;
    await send(2);
    await vi.waitUntil(() => received.length === 1, { timeout: 1000 });
    expect(received[0]).toMatchObject({ address: '/avatar/parameters/X', args: [{ type: 'i', value: 2 }] });
  });
});

describe('SEC-04 state caps', () => {
  const newState = (sender = vi.fn(async () => 1)) => new VrcState(testConfig('--no-local-config'), sender);

  it('ignores new parameter names at capacity but keeps updating known ones', () => {
    const state = newState();
    for (let index = 0; index < maxParameters + 50; index++) {
      state.receive({ address: `/avatar/parameters/P${index}`, args: [{ type: 'i', value: index }] });
    }
    expect(state.listParameters()).toHaveLength(maxParameters);
    expect(state.getParameter(`P${maxParameters}`)).toBeUndefined();
    state.receive({ address: '/avatar/parameters/P0', args: [{ type: 'i', value: -1 }] });
    expect(state.getParameter('P0')).toMatchObject({ value: -1 });
    const live = (state as unknown as { liveParameters: Map<string, unknown> }).liveParameters;
    expect(live.size).toBe(maxParameters);
  });

  it('caps camera and dolly entries', () => {
    const state = newState();
    for (let index = 0; index < maxCameraEntries + 20; index++) {
      state.receive({ address: `/usercamera/Extra${index}`, args: [{ type: 'f', value: index }] });
    }
    expect(state.cameraState.size).toBe(maxCameraEntries);
    expect(state.cameraState.has(`/usercamera/Extra${maxCameraEntries}`)).toBe(false);
    state.receive({ address: '/usercamera/Extra0', args: [{ type: 'f', value: 42 }] });
    expect(state.cameraState.get('/usercamera/Extra0')).toBe(42);
    const liveCamera = (state as unknown as { liveCamera: Map<string, unknown> }).liveCamera;
    expect(liveCamera.size).toBe(maxCameraEntries);
  });

  it('replaces oversized strings and blobs with null before storing them', () => {
    const state = newState();
    const exact = 'a'.repeat(maxScalarBytes);
    state.receive({ address: '/avatar/parameters/Exact', args: [{ type: 's', value: exact }] });
    state.receive({ address: '/avatar/parameters/Long', args: [{ type: 's', value: exact + 'a' }] });
    // 3-byte UTF-8 characters exceed the byte limit while staying below it in UTF-16 length.
    state.receive({ address: '/avatar/parameters/Wide', args: [{ type: 's', value: '€'.repeat(6000) }] });
    state.receive({ address: '/avatar/parameters/Blob', args: [{ type: 'b', value: Buffer.alloc(maxScalarBytes) }] });
    state.receive({ address: '/avatar/parameters/SmallBlob', args: [{ type: 'b', value: Buffer.from([1, 2, 3]) }] });
    state.receive({ address: '/avatar/parameters/Mixed', args: [{ type: 'i', value: 1 }, { type: 's', value: exact + 'a' }] });
    expect(state.getParameter('Exact')?.value).toBe(exact);
    expect(state.getParameter('Long')?.value).toBeNull();
    expect(state.getParameter('Wide')?.value).toBeNull();
    expect(state.getParameter('Blob')?.value).toBeNull();
    expect(state.getParameter('SmallBlob')?.value).toBe('AQID');
    expect(state.getParameter('Mixed')?.value).toEqual([1, null]);
    expect(state.getRecentOsc().find(item => item.address === '/avatar/parameters/Long')?.value).toBeNull();
  });

  it('clears all camera state when the OSCQuery peer disconnects or changes', async () => {
    const state = newState();
    const camera = state as unknown as { liveCamera: Map<string, unknown> };
    state.receive({ address: '/usercamera/Zoom', args: [{ type: 'f', value: 30 }] });
    state.cameraRanges.set('/usercamera/Zoom', [{ MIN: 20, MAX: 150 }]);
    await state.setOscQueryPeer(null);
    expect(state.cameraState.size).toBe(0);
    expect(state.cameraRanges.size).toBe(0);
    expect(camera.liveCamera.size).toBe(0);

    await state.setOscQueryPeer({ baseUrl: 'http://127.0.0.1:1', oscHost: '127.0.0.1', oscPort: 9000 });
    state.receive({ address: '/dolly/Play', args: [{ type: 'T' }] });
    await state.setOscQueryPeer({ baseUrl: 'http://127.0.0.1:1', oscHost: '127.0.0.1', oscPort: 9000 });
    expect(state.cameraState.get('/dolly/Play')).toBe(true);
    await state.setOscQueryPeer({ baseUrl: 'http://127.0.0.1:2', oscHost: '127.0.0.1', oscPort: 9000 });
    expect(state.cameraState.size).toBe(0);
    expect(camera.liveCamera.size).toBe(0);
    await state.stop();
  });
});

describe('SEC-06 tool and wait limits', () => {
  it('rejects oversized parameter batches and timeouts at the tool boundary', async () => {
    const client = await connectInMemory(createRuntime('--no-local-config'));
    const { tools } = await client.listTools();
    const set = tools.find(tool => tool.name === 'set_avatar_parameters')!.inputSchema.properties!;
    expect(set.parameters).toMatchObject({ maxItems: 100 });
    expect(set.confirmTimeoutMs).toMatchObject({ maximum: 30_000 });
    expect(tools.find(tool => tool.name === 'change_avatar')!.inputSchema.properties!.timeoutMs).toMatchObject({ maximum: 60_000 });

    const parameters = Array.from({ length: 101 }, (_, index) => ({ name: `P${index}`, value: 1 }));
    for (const [name, args] of [
      ['set_avatar_parameters', { parameters }],
      ['set_avatar_parameters', { parameters: [{ name: 'P', value: 1 }], confirmTimeoutMs: 30_001 }],
      ['change_avatar', { avatarId: 'avtr_next', timeoutMs: 60_001 }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, name).toBe(true);
    }
  });

  it('indexes listeners by parameter and removes empty sets', async () => {
    vi.useFakeTimers();
    try {
      const state = new VrcState(testConfig('--no-local-config'), vi.fn(async () => 1));
      const internals = state as unknown as { parameterListeners: Map<string, Set<unknown>>; avatarListeners: Set<unknown> };
      const a = state.waitForParameterValue('A', 1000);
      const a2 = state.waitForParameterValue('A', 1000);
      const avatar = state.waitForAvatarChange('avtr_next', 1000);
      expect(internals.parameterListeners.get('A')?.size).toBe(2);
      expect(internals.avatarListeners.size).toBe(1);
      state.receive({ address: '/avatar/parameters/B', args: [{ type: 'i', value: 1 }] });
      expect(state.getPendingWaitCount()).toBe(3);
      state.receive({ address: '/avatar/parameters/A', args: [{ type: 'i', value: 7 }] });
      await expect(a).resolves.toBe(7);
      await expect(a2).resolves.toBe(7);
      expect(internals.parameterListeners.has('A')).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(avatar).resolves.toBeNull();
      expect(internals.avatarListeners.size).toBe(0);
      expect(state.getPendingWaitCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('limits concurrent waits and fails before sending when the limit is reached', async () => {
    vi.useFakeTimers();
    try {
      const sender = vi.fn(async () => 1);
      const state = new VrcState(testConfig('--no-local-config'), sender);
      const abort = new AbortController();
      const waits = Array.from({ length: maxPendingWaits }, (_, index) => state.waitForParameterValue(`W${index}`, 10_000, abort.signal));
      expect(state.getPendingWaitCount()).toBe(maxPendingWaits);
      expect(() => state.waitForParameterValue('Overflow', 1000)).toThrow(/Too many pending/);
      expect(() => state.waitForAvatarChange('avtr_next', 1000)).toThrow(/Too many pending/);
      await expect(state.setAvatarParameter('Blend', 1, 1000)).rejects.toThrow(/Too many pending/);
      expect(sender).not.toHaveBeenCalled();
      // Without confirmation no wait is needed, so the write still goes through.
      await expect(state.setAvatarParameter('Blend', 1, 0)).resolves.toMatchObject({ deliveryStatus: 'sent' });

      abort.abort();
      await Promise.allSettled(waits);
      expect(state.getPendingWaitCount()).toBe(0);
      const next = state.waitForParameterValue('Again', 1000);
      expect(state.getPendingWaitCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(next).resolves.toBeNull();
      expect(state.getPendingWaitCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SEC-09 local avatar configuration', () => {
  it('rejects endpoints outside /avatar/parameters/', async () => {
    const root = await tempDirectory();
    await writeAvatar(root, 'usr_test', 'avtr_valid', 'Valid', {
      parameters: [{ name: 'Ok', input: { address: '/avatar/parameters/Ok', type: 'Bool' } }],
    });
    for (const [index, address] of ['/input/Jump', '/chatbox/input', '/dolly/Play', '/avatar/parametersX',
      '/avatar/parameters/', '/avatar/parameters/A B', '/avatar/parameters/A\0'].entries()) {
      await writeAvatar(root, 'usr_test', `avtr_bad${index}`, 'Bad', {
        parameters: [{ name: 'Bad', input: { address, type: 'Bool' } }],
      });
    }
    await writeAvatar(root, 'usr_test', 'avtr_badoutput', 'Bad output', {
      parameters: [{ name: 'Bad', output: { address: '/input/Jump', type: 'Bool' } }],
    });
    const { avatars } = await loadLocalConfig(testConfig('--osc-config-dir', root));
    expect([...avatars.keys()]).toEqual(['avtr_valid']);
  });

  it('skips oversized files and truncates parameters per avatar', async () => {
    const root = await tempDirectory();
    const big = await writeAvatar(root, 'usr_test', 'avtr_big', 'Big');
    await writeFile(big, JSON.stringify({ id: 'avtr_big', name: 'Big', parameters: [] }) + ' '.repeat(maxAvatarFileBytes));
    const parameters = Array.from({ length: maxParametersPerAvatar + 10 }, (_, index) =>
      ({ name: `P${index}`, input: { address: `/avatar/parameters/P${index}`, type: 'Int' } }));
    await writeAvatar(root, 'usr_test', 'avtr_many', 'Many', { parameters });
    const { avatars } = await loadLocalConfig(testConfig('--osc-config-dir', root));
    expect(avatars.has('avtr_big')).toBe(false);
    expect(avatars.get('avtr_many')?.parameters).toHaveLength(maxParametersPerAvatar);
  });

  it('caps files per profile while always reading the active avatar', async () => {
    const root = await tempDirectory();
    const directory = join(root, 'usr_test', 'Avatars');
    await mkdir(directory, { recursive: true });
    const ids = Array.from({ length: maxAvatarFiles + 5 }, (_, index) => `avtr_${String(index).padStart(5, '0')}`);
    await Promise.all(ids.map(id => writeFile(join(directory, id + '.json'), JSON.stringify({ id, name: id, parameters: [] }))));
    const config = testConfig('--osc-config-dir', root);
    const all = await loadLocalConfig(config);
    expect(all.avatars.size).toBe(maxAvatarFiles);
    expect(all.avatars.has(ids.at(-1)!)).toBe(false);
    const active = await loadLocalConfig(config, ids.at(-1));
    expect(active.avatars.size).toBe(maxAvatarFiles);
    expect(active.avatars.has(ids.at(-1)!)).toBe(true);
  });

  it('does not follow symlinked avatar files', async ({ skip }) => {
    const root = await tempDirectory();
    const outside = await tempDirectory();
    const target = join(outside, 'avtr_link.json');
    await writeFile(target, JSON.stringify({ id: 'avtr_link', name: 'Linked', parameters: [] }));
    const directory = join(root, 'usr_test', 'Avatars');
    await mkdir(directory, { recursive: true });
    try {
      await symlink(target, join(directory, 'avtr_link.json'), 'file');
    } catch {
      skip('Symlinks are not available on this system.');
    }
    await writeAvatar(root, 'usr_test', 'avtr_real', 'Real');
    const { avatars } = await loadLocalConfig(testConfig('--osc-config-dir', root), 'avtr_link');
    expect([...avatars.keys()]).toEqual(['avtr_real']);
  });
});
