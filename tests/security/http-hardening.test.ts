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
    if (origin) {
      expect(response.headers.get('access-control-allow-origin')).toBe(origin);
      expect(response.headers.get('vary')).toBe('Origin');
      expect(response.headers.get('access-control-expose-headers')).toBe('Mcp-Session-Id');
    } else {
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    }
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

it('handles CORS preflight and sets CORS headers for allowed origins on /mcp and /health', async () => {
  const runtime = createRuntime('--no-local-config');
  const token = 'fixture-opaque-token';
  const config = testConfig('--transport', 'http', '--http-token', token, '--allowed-origins', 'https://trusted.example');
  const server = await startHttpTransport(config, () => runtime.createMcpServer());
  onTestFinished(() => server.close());
  const base = 'http://127.0.0.1:' + server.port;
  const validAuth = 'Bearer ' + token;
  const expectedAllowHeaders = 'Content-Type, Authorization, Mcp-Session-Id, Last-Event-ID, MCP-Protocol-Version';

  // Allowed-origin OPTIONS preflight succeeds with 204 without a Bearer token.
  for (const [path, allowMethods] of [
    ['/mcp', 'POST, GET, DELETE, OPTIONS'],
    ['/health', 'GET, OPTIONS'],
  ] as const) {
    for (const origin of ['https://trusted.example', 'http://localhost:4444']) {
      const response = await fetch(base + path, {
        method: 'OPTIONS',
        headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' },
      });
      expect(response.status).toBe(204);
      expect(await response.text()).toBe('');
      expect(response.headers.get('access-control-allow-origin')).toBe(origin);
      expect(response.headers.get('vary')).toBe('Origin');
      expect(response.headers.get('access-control-expose-headers')).toBe('Mcp-Session-Id');
      expect(response.headers.get('access-control-allow-methods')).toBe(allowMethods);
      expect(response.headers.get('access-control-allow-headers')).toBe(expectedAllowHeaders);
      expect(response.headers.get('access-control-max-age')).toBe('600');
    }
  }

  // Disallowed-origin OPTIONS is rejected with 403 and no ACAO header.
  for (const path of ['/mcp', '/health'] as const) {
    const response = await fetch(base + path, {
      method: 'OPTIONS',
      headers: { Origin: 'https://untrusted.example' },
    });
    expect(response.status).toBe(403);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(await response.json()).toMatchObject({ error: { message: 'Origin is not allowed.' } });
  }

  // Non-CORS OPTIONS (no Origin header) is rejected cleanly with 405 and Allow header.
  for (const [path, allow] of [
    ['/mcp', 'POST, GET, DELETE'],
    ['/health', 'GET'],
  ] as const) {
    const response = await fetch(base + path, { method: 'OPTIONS' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe(allow);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(await response.json()).toMatchObject({ error: { message: 'Method not allowed.' } });
  }

  // Allowed-origin POST /mcp initialize carries CORS headers including exposed Mcp-Session-Id.
  const init = await fetch(base + '/mcp', {
    method: 'POST',
    headers: {
      Authorization: validAuth,
      Origin: 'https://trusted.example',
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'cors-test', version: '1.0.0' },
      },
    }),
  });
  expect(init.status).toBe(200);
  expect(init.headers.get('access-control-allow-origin')).toBe('https://trusted.example');
  expect(init.headers.get('vary')).toBe('Origin');
  expect(init.headers.get('access-control-expose-headers')).toBe('Mcp-Session-Id');
  expect(init.headers.get('mcp-session-id')).toEqual(expect.any(String));
  await init.text();
});

it('rejects a non-loopback HTTP bind without a token even for direct API callers', async () => {
  const runtime = createRuntime('--no-local-config');
  await expect(startHttpTransport({ ...testConfig('--transport', 'http'), httpHost: '0.0.0.0' },
    () => runtime.createMcpServer())).rejects.toThrow(/Bearer token is required/);
});
