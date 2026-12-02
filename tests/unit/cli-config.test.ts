import { describe, expect, it } from 'vitest';
import { isLoopbackHost, parseCliArgs } from '../../src/config/cli.js';

describe('CLI configuration', () => {
  it('enables the panel by default and accepts the opt-out and the HTML override from CLI or environment', () => {
    expect(parseCliArgs([], {}).noMcpApp).toBe(false);
    const env = { VRCHAT_MCP_NO_MCP_APP: 'true', VRCHAT_MCP_APP_HTML: 'env.html' };
    expect(parseCliArgs([], env)).toMatchObject({ noMcpApp: true, appHtml: 'env.html' });
    expect(parseCliArgs(['--no-mcp-app', '--app-html', 'ui copy.html'], { ...env, VRCHAT_MCP_NO_MCP_APP: 'false' }))
      .toMatchObject({ noMcpApp: true, appHtml: 'ui copy.html' });
    expect(() => parseCliArgs(['--app-html='], {})).toThrow(/appHtml/);
  });

  it('uses explicit arguments before environment values and uses OSCQuery-dependent defaults', () => {
    expect(parseCliArgs([], {})).toMatchObject({
      transport: 'stdio', httpHost: '127.0.0.1', httpPort: 3333, oscSendPort: 9000, oscReceivePort: 9001,
      oscReceivePortFallback: true, oscqueryHttpPort: 0, logLevel: 'info', allowRawOsc: false,
      chatboxDraftByDefault: false,
    });
    for (const args of [['--osc-receive-port', '9001'], ['--no-oscquery']]) {
      expect(parseCliArgs(args, {})).toMatchObject({ oscReceivePort: 9001, oscReceivePortFallback: false });
    }
    expect(parseCliArgs([], { VRCHAT_MCP_OSC_RECEIVE_PORT: '9100' }))
      .toMatchObject({ oscReceivePort: 9100, oscReceivePortFallback: false });
    const env = {
      VRCHAT_MCP_TRANSPORT: 'http', VRCHAT_MCP_HTTP_PORT: '4000', VRCHAT_MCP_OSC_SEND_PORT: '12345',
      VRCHAT_MCP_NO_OSCQUERY: 'true', VRCHAT_MCP_LOG_LEVEL: 'warn', LOG_LEVEL: 'error',
    };
    expect(parseCliArgs([], env)).toMatchObject({
      transport: 'http', httpPort: 4000, oscSendPort: 12345, oscReceivePort: 9001, logLevel: 'warn',
    });
    expect(parseCliArgs(['--transport', 'stdio', '--osc-receive-port', '0', '--osc-send-port', '9001',
      '--log-level', 'error', '--debug'], env)).toMatchObject({
      transport: 'stdio', httpPort: 4000, oscReceivePort: 0, oscSendPort: 9001, logLevel: 'debug',
    });
    expect(parseCliArgs([], { LOG_LEVEL: 'debug' }).logLevel).toBe('debug');
  });

  it('parses list fields and keeps help and version available with invalid deployment settings', () => {
    expect(parseCliArgs(['--allowed-origins', ' https://example.test , http://localhost:1234 ',
      '--allow-raw-osc', '--raw-osc-prefixes', '/input/, /tracking/'], {})).toMatchObject({
      allowedOrigins: ['https://example.test', 'http://localhost:1234'], allowRawOsc: true,
      rawOscPrefixes: ['/input/', '/tracking/'],
    });
    expect(parseCliArgs(['-h'], { VRCHAT_MCP_HTTP_PORT: 'invalid' }).help).toBe(true);
    expect(parseCliArgs(['-v'], { VRCHAT_MCP_TRANSPORT: 'invalid' }).version).toBe(true);
  });

  it.each(['--http-port', '--osc-send-port', '--osc-receive-port', '--oscquery-http-port'])(
    'validates both boundaries and rejects malformed values for %s', flag => {
      expect(() => parseCliArgs([flag, '0'], {})).not.toThrow();
      expect(() => parseCliArgs([flag, '65535'], {})).not.toThrow();
      for (const value of ['-1', '65536', '1.5', '1e3', 'abc', '']) {
        expect(() => parseCliArgs([flag + '=' + value], {})).toThrow(/Ports must be integers/);
      }
    },
  );

  it('keeps LAN OSCQuery discovery opt-in through the flag or environment', () => {
    expect(parseCliArgs([], {}).allowLanOscQuery).toBe(false);
    expect(parseCliArgs(['--allow-lan-oscquery'], {}).allowLanOscQuery).toBe(true);
    expect(parseCliArgs([], { VRCHAT_MCP_ALLOW_LAN_OSCQUERY: 'true' }).allowLanOscQuery).toBe(true);
    expect(parseCliArgs([], { VRCHAT_MCP_ALLOW_LAN_OSCQUERY: 'false' }).allowLanOscQuery).toBe(false);
    expect(parseCliArgs(['--allow-lan-oscquery'], { VRCHAT_MCP_ALLOW_LAN_OSCQUERY: 'false' }).allowLanOscQuery).toBe(true);
    expect(() => parseCliArgs([], { VRCHAT_MCP_ALLOW_LAN_OSCQUERY: 'maybe' })).toThrow(/allowLanOscQuery/);
    expect(() => parseCliArgs(['--allow-lan-oscquery=yes'], {})).toThrow(/Invalid command-line options/);
  });

  it('requires a valid Bearer token for non-loopback HTTP', () => {
    for (const host of ['localhost', '127.0.0.2', '::1', '[::1]']) expect(isLoopbackHost(host)).toBe(true);
    for (const host of ['0.0.0.0', '127.1', '127.0.0.1.evil.test']) expect(isLoopbackHost(host)).toBe(false);
    const args = ['--transport', 'http', '--http-host', '0.0.0.0'];
    expect(() => parseCliArgs(args, {})).toThrow(/--http-token is required/);
    expect(() => parseCliArgs(args, { VRCHAT_MCP_HTTP_TOKEN: 'invalid token' })).toThrow(/httpToken/);
    expect(parseCliArgs(args, { VRCHAT_MCP_HTTP_TOKEN: 'opaque-test-token' }).httpToken).toBe('opaque-test-token');
    expect(() => parseCliArgs(['--transport', 'sse'], {})).toThrow(/transport/);
  });
});
