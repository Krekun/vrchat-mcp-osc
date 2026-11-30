import { readFileSync } from 'node:fs';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect, it, onTestFinished } from 'vitest';
import { startHttpTransport } from '../../src/mcp/transports.js';
import { call, connectInMemory, createRuntime, fakeVrchat, readJson, testConfig } from '../helpers/fixtures.js';

const { version: packageVersion } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

it('initializes, advertises capabilities, and round-trips tools and resources in memory', async () => {
  const runtime = createRuntime('--no-local-config');
  const client = await connectInMemory(runtime);
  expect(client.getServerVersion()).toMatchObject({ name: 'vrchat-mcp-osc', version: packageVersion });
  expect(client.getServerCapabilities()).toMatchObject({ tools: expect.any(Object), resources: expect.any(Object) });
  await client.ping();
  expect(await call(client, 'get_connection_status')).toEqual(await readJson(client, 'vrchat://status'));
});

it('uses independent Streamable HTTP sessions with shared VRChat state and supports DELETE', async () => {
  const fake = await fakeVrchat();
  const runtime = createRuntime('--no-local-config', '--osc-send-port', String(fake.port));
  const token = 'fixture-http-token';
  const headers = { Authorization: 'Bearer ' + token };
  const http = await startHttpTransport(testConfig('--transport', 'http', '--http-token', token), () => runtime.createMcpServer());
  onTestFinished(() => http.close());
  await runtime.start();
  const endpoint = new URL('http://127.0.0.1:' + http.port + '/mcp');

  async function connect() {
    const client = new Client({ name: 'http-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers } });
    onTestFinished(() => client.close());
    await client.connect(transport, { timeout: 3000 });
    return { client, transport };
  }

  const first = await connect();
  const second = await connect();
  const firstSession = first.transport.sessionId;
  expect(firstSession).toEqual(expect.any(String));
  expect(second.transport.sessionId).toEqual(expect.any(String));
  expect(second.transport.sessionId).not.toBe(firstSession);
  expect(first.client.getServerVersion()?.name).toBe('vrchat-mcp-osc');
  expect((await first.client.listTools()).tools).toHaveLength(19);
  expect((await second.client.listResources()).resources).toHaveLength(6);

  fake.setEcho(() => true);
  await call(first.client, 'set_avatar_parameters', { parameters: [{ name: 'Blend', value: 1 }], confirmTimeoutMs: 1000 });
  expect(await readJson(second.client, 'vrchat://avatar/parameters/Blend')).toMatchObject({ value: 1 });
  await first.transport.terminateSession();
  const stale = await fetch(endpoint, { method: 'DELETE', headers: { ...headers, 'Mcp-Session-Id': firstSession! } });
  expect(stale.status).toBe(404);
  await stale.json();
  await second.client.ping();
});
