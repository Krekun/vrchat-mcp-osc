import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  Client, DEFAULT_NEGOTIATED_PROTOCOL_VERSION, ReadBuffer, StreamableHTTPClientTransport,
  isJSONRPCResultResponse, serializeMessage,
  type JSONRPCMessage,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runCli } from '../../src/cli.js';
import { panelUri } from '../../src/mcp/app.js';
import { logger } from '../../src/utils/logger.js';
import { tempDirectory, testConfig } from '../helpers/fixtures.js';

const { version: packageVersion } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
const bundle = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const args = [bundle, '--no-local-config', '--osc-send-port', '0', '--osc-receive-port', '0'];
// An installed client may set VRCHAT_MCP_* variables in the environment running the tests.
const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
  entry[1] !== undefined && !/^VRCHAT_MCP_|^LOG_LEVEL$/i.test(entry[0])));

const httpHost = '127.0.0.1';
const httpToken = 'fixture-cli-http-token';
const httpArgs = [
  '--transport', 'http', '--http-host', httpHost, '--http-port', '0', '--http-token', httpToken,
  '--no-local-config', '--no-oscquery', '--osc-receive-port', '0', '--osc-send-port', '0',
];

async function expectBundledPanel(client: Client) {
  const mimeType = 'text/html;profile=mcp-app';
  expect((await client.listTools(undefined, { timeout: 3000 })).tools).toHaveLength(22);
  const { resources } = await client.listResources(undefined, { timeout: 3000 });
  expect(resources).toHaveLength(7);
  expect(resources).toContainEqual(expect.objectContaining({ uri: panelUri, mimeType }));
  expect(await client.readResource({ uri: panelUri }, { timeout: 3000 })).toMatchObject({
    contents: [{ uri: panelUri, mimeType, text: expect.stringContaining('<title>VRChat Control Panel</title>') }],
  });
  expect(await client.callTool({ name: 'open_vrchat_panel', arguments: {} }, { timeout: 3000 })).toMatchObject({
    structuredContent: { schemaVersion: 1, tab: 'avatar' },
  });
}

async function waitForHttpPort(readStderr: () => string): Promise<number> {
  let port = 0;
  await expect.poll(() => {
    const records = readStderr().split('\n').slice(0, -1).map(line => JSON.parse(line));
    const http = records.find(record => record.message === 'MCP HTTP is listening');
    if (Number.isInteger(http?.port) && records.some(record => record.message === 'VRChat OSC is listening')) {
      port = http.port;
    }
    return port;
  }, { timeout: 3000 }).toBeGreaterThan(0);
  return port;
}

async function withinTwoSeconds<T>(result: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), 2000);
    });
    return await Promise.race([result, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function expectPortReleased(port: number): Promise<void> {
  const server = createServer();
  server.listen({ port, host: httpHost });
  await once(server, 'listening');
  const closed = once(server, 'close');
  server.close();
  await closed;
}

it('connects the installed v2 StdioClientTransport to the built CLI', async () => {
  const client = new Client({ name: 'stdio-client-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [...args, '--no-oscquery'], env, stderr: 'pipe', cwd: await tempDirectory() });
  onTestFinished(() => client.close());
  await client.connect(transport, { timeout: 3000 });
  expect(client.getServerVersion()).toMatchObject({ name: 'vrchat-mcp-osc', version: packageVersion });
  await expectBundledPanel(client);
});

it('serves initialize, tools/list and resources/list and exits zero within two seconds of stdin EOF', async () => {
  // Own the process and close just stdin so the observed exit code cannot come from the SDK's signal fallback.
  const child = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const closed = once(child, 'close');
  void closed.catch(() => {});
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const buffer = new ReadBuffer();
  const responses = new Map<number | string, JSONRPCMessage>();
  const streamErrors: Error[] = [];
  child.stdin.on('error', error => streamErrors.push(error));
  child.stdout.on('data', (chunk: Buffer) => {
    try {
      buffer.append(chunk);
      for (let message = buffer.readMessage(); message; message = buffer.readMessage()) {
        if ('id' in message && message.id !== undefined) responses.set(message.id, message);
      }
    } catch (error) {
      streamErrors.push(error instanceof Error ? error : new Error(String(error)));
    }
  });

  function send(message: JSONRPCMessage) {
    child.stdin.write(serializeMessage(message));
  }

  async function request(id: number, method: string, params?: Record<string, unknown>) {
    send({ jsonrpc: '2.0', id, method, ...(params && { params }) });
    await expect.poll(() => {
      if (streamErrors.length || child.exitCode !== null) throw new Error(stderr || String(streamErrors[0]));
      return responses.get(id);
    }, { timeout: 3000, interval: 10 }).toBeDefined();
    const response = responses.get(id);
    if (!response || !isJSONRPCResultResponse(response)) throw new Error('Unexpected MCP response: ' + JSON.stringify(response));
    return response.result;
  }

  expect(await request(1, 'initialize', {
    protocolVersion: DEFAULT_NEGOTIATED_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'smoke-test', version: '1.0.0' },
  })).toMatchObject({ serverInfo: { name: 'vrchat-mcp-osc', version: packageVersion } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const tools = await request(2, 'tools/list');
  expect(tools.tools).toHaveLength(22);
  expect(tools.tools).toContainEqual(expect.objectContaining({ name: 'get_connection_status' }));
  const resources = await request(3, 'resources/list');
  expect(resources.resources).toHaveLength(7);
  expect(resources.resources).toContainEqual(expect.objectContaining({ uri: 'vrchat://status' }));
  // Ensure EOF exercises the shutdown of a started OSC/OSCQuery runtime.
  await expect.poll(() => stderr, { timeout: 3000 }).toContain('VRChat OSC is listening');

  const started = performance.now();
  child.stdin.end();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('CLI did not exit within two seconds. ' + stderr)), 2000);
    });
    expect(await Promise.race([closed, deadline])).toEqual([0, null]);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(streamErrors).toEqual([]);
  } finally {
    clearTimeout(timeout);
  }
});

it('serves authenticated HTTP from the built CLI and releases its port within two seconds of SIGTERM', async () => {
  const child = spawn(process.execPath, [bundle, ...httpArgs], {
    env, cwd: await tempDirectory(), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  });
  const closed = once(child, 'close');
  void closed.catch(() => {});
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const port = await waitForHttpPort(() => stderr);
  const base = `http://${httpHost}:${port}`;
  const headers = { Authorization: 'Bearer ' + httpToken };

  const denied = await fetch(base + '/health', { signal: AbortSignal.timeout(3000) });
  await denied.json();
  expect(denied.status).toBe(401);
  const health = await fetch(base + '/health', { headers, signal: AbortSignal.timeout(3000) });
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({ status: 'ok' });

  const client = new Client({ name: 'http-cli-bundle-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers } });
  try {
    await client.connect(transport, { timeout: 3000 });
    await expectBundledPanel(client);
  } finally {
    await client.close();
  }

  const started = performance.now();
  expect(child.kill('SIGTERM')).toBe(true);
  const exit = await withinTwoSeconds(closed, 'CLI did not exit within two seconds of SIGTERM. ' + stderr);
  expect(performance.now() - started).toBeLessThan(2000);
  if (process.platform === 'win32' && exit[1] !== null) expect(exit).toEqual([null, 'SIGTERM']);
  else expect(exit).toEqual([0, null]);
  await expectPortReleased(port);
});

it.each(['SIGTERM', 'SIGINT'] as const)('shuts down in-process on %s and releases the HTTP port and process listeners', async signal => {
  const listeners = () => ({
    SIGTERM: process.listeners('SIGTERM'),
    SIGINT: process.listeners('SIGINT'),
    stdinEnd: process.stdin.listeners('end'),
    stdinClose: process.stdin.listeners('close'),
  });
  const before = listeners();
  let stderr = '';
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
    stderr += String(chunk);
    return true;
  });
  const running = runCli(httpArgs, {});
  const stop = process.listeners(signal).find(listener => !before[signal].includes(listener));
  const timeoutMessage = 'runCli did not shut down within two seconds of ' + signal;
  onTestFinished(async () => {
    try {
      if (stop && process.listeners(signal).includes(stop)) {
        stop(signal);
        await withinTwoSeconds(running, timeoutMessage);
      }
    } finally {
      await logger.close();
      logger.configure(testConfig());
      stderrSpy.mockRestore();
    }
  });

  const port = await waitForHttpPort(() => stderr);
  expect(stop).toBeDefined();
  expect(process.emit(signal)).toBe(true);
  expect(await withinTwoSeconds(running, timeoutMessage)).toBe(0);
  expect(listeners()).toEqual(before);
  await expectPortReleased(port);
});
