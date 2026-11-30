import { get } from 'node:http';
import { expect, it, onTestFinished } from 'vitest';
import { startHttpTransport } from '../../src/mcp/transports.js';
import { createRuntime, testConfig } from '../helpers/fixtures.js';

it('enforces Origin, Host and Bearer checks, and keeps health minimal', async () => {
  const runtime = createRuntime('--no-local-config');
  const token = 'fixture-opaque-token';
  const config = testConfig('--transport', 'http', '--http-token', token, '--allowed-origins', 'https://trusted.example');
  const server = await startHttpTransport(config, () => runtime.createMcpServer());
  onTestFinished(() => server.close());
  const base = 'http://127.0.0.1:' + server.port;
  const validAuth = 'Bearer ' + token;
  const request = (path: string, headers: Record<string, string> = {}, method = 'GET') => fetch(base + path, { method, headers });

  for (const origin of ['https://untrusted.example', 'http://127.0.0.1.untrusted.example', 'null', 'http://127.1']) {
    const response = await request('/mcp', { Authorization: validAuth, Origin: origin });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { message: 'Origin is not allowed.' } });
  }
  // Node fetch derives Host from the request URL. Use node:http to send the header verbatim.
  const rebinding = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
    get(base + '/health', { headers: { Authorization: validAuth, Host: 'rebinding.example' } }, async response => {
      try {
        let body = '';
        for await (const chunk of response.setEncoding('utf8')) body += chunk;
        resolve({ status: response.statusCode, body });
      } catch (error) { reject(error); }
    }).on('error', reject);
  });
  expect(rebinding.status).toBe(403);
  expect(JSON.parse(rebinding.body)).toMatchObject({ error: { message: 'Host is not allowed.' } });

  for (const authorization of [undefined, 'Bearer fixture-wrong', 'Basic ' + token]) {
    const response = await request('/mcp', authorization ? { Authorization: authorization } : {});
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.json()).toMatchObject({ error: { message: 'Invalid or missing Bearer token.' } });
  }

  for (const origin of [undefined, 'https://trusted.example', 'http://localhost:4444']) {
    const response = await request('/health', { Authorization: validAuth, ...(origin ? { Origin: origin } : {}) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  }

  const method = await request('/mcp', { Authorization: validAuth }, 'PATCH');
  expect(method.status).toBe(405);
  expect(method.headers.get('allow')).toBe('POST, GET, DELETE');
  await method.json();
  const path = await request('/not-mcp', { Authorization: validAuth });
  expect(path.status).toBe(404);
  await path.json();
});

it('rejects a non-loopback HTTP bind without a token even for direct API callers', async () => {
  const runtime = createRuntime('--no-local-config');
  await expect(startHttpTransport({ ...testConfig('--transport', 'http'), httpHost: '0.0.0.0' },
    () => runtime.createMcpServer())).rejects.toThrow(/Bearer token is required/);
});
