import { isIP } from 'node:net';
import { parseArgs } from 'node:util';
import { z } from 'zod';

export const userIdSchema = z.string().regex(/^usr_[a-zA-Z0-9_-]+$/);
export const avatarIdSchema = z.string().regex(/^avtr_[a-zA-Z0-9_-]+$/);
const defaultPrefixes = '/avatar/parameters/,/input/,/chatbox/,/usercamera/,/dolly/,/tracking/';
const host = z.string().min(1).regex(/^[a-zA-Z0-9.:-]+$/);
const port = z.preprocess(value => typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value,
  z.number().int().min(0).max(65535));
const flag = z.union([z.boolean(), z.stringbool()]);
const csv = (value: string) => value.split(',').map(item => item.trim()).filter(Boolean);
const origin = z.string().refine(value => {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && value === url.origin;
  } catch { return false; }
});

export function isLoopbackHost(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (name === 'localhost' || (isIP(name) === 4 && name.startsWith('127.'))) return true;
  return isIP(name) === 6 && new URL(`http://[${name}]/`).hostname === '[::1]';
}

const configSchema = z.object({
  transport: z.enum(['stdio', 'http']),
  httpHost: host,
  httpPort: port,
  httpToken: z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/).optional(),
  allowedOrigins: z.string().transform(csv).pipe(z.array(origin)),
  oscSendHost: host,
  oscSendPort: port,
  oscReceiveHost: host,
  oscReceivePort: port.optional(),
  noOscQuery: flag,
  oscqueryHttpPort: port,
  allowLanOscQuery: flag,
  vrcUserId: userIdSchema.optional(),
  noLocalConfig: flag,
  oscConfigDir: z.string().min(1).optional(),
  noMcpApp: flag,
  appHtml: z.string().min(1).optional(),
  allowRawOsc: flag,
  rawOscPrefixes: z.string().transform(csv).pipe(z.array(z.string().regex(/^\/[^\s]*$/u).refine(value => !value.includes('\0')))),
  chatboxDraftByDefault: flag,
  logLevel: z.enum(['error', 'warn', 'info', 'debug']),
  logFile: z.string().min(1).optional(),
}).transform(config => ({
  ...config,
  // VRChat may keep sending to its default port even when OSCQuery discovery succeeds in the other direction.
  oscReceivePort: config.oscReceivePort ?? 9001,
  oscReceivePortFallback: config.oscReceivePort === undefined && !config.noOscQuery,
}));

export type CliConfig = z.output<typeof configSchema>;
export type CliOptions = CliConfig & { help: boolean; version: boolean };

export function parseCliArgs(args = process.argv.slice(2), env = process.env): CliOptions {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      transport: { type: 'string' }, 'http-host': { type: 'string' }, 'http-port': { type: 'string' },
      'http-token': { type: 'string' }, 'allowed-origins': { type: 'string' },
      'osc-send-host': { type: 'string' }, 'osc-send-port': { type: 'string' },
      'osc-receive-host': { type: 'string' }, 'osc-receive-port': { type: 'string' },
      'no-oscquery': { type: 'boolean' }, 'oscquery-http-port': { type: 'string' },
      'allow-lan-oscquery': { type: 'boolean' },
      'vrc-user-id': { type: 'string' }, 'no-local-config': { type: 'boolean' }, 'osc-config-dir': { type: 'string' },
      'no-mcp-app': { type: 'boolean' }, 'app-html': { type: 'string' },
      'allow-raw-osc': { type: 'boolean' }, 'raw-osc-prefixes': { type: 'string' },
      'chatbox-draft-by-default': { type: 'boolean' }, 'log-level': { type: 'string' },
      debug: { type: 'boolean' }, 'log-file': { type: 'string' },
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    } }));
  } catch {
    throw new Error('Invalid command-line options. See --help.');
  }

  // Help and version remain available even if deployment environment variables are invalid.
  const { help = false, version = false } = values;
  if (help || version) return { ...parseCliArgs([], {}), help, version };
  const settings = <T>(name: string, cli: T | undefined, fallback?: T) => cli ?? env[`VRCHAT_MCP_${name}`] ?? fallback;
  const result = configSchema.safeParse({
    transport: settings('TRANSPORT', values.transport, 'stdio'),
    httpHost: settings('HTTP_HOST', values['http-host'], '127.0.0.1'),
    httpPort: settings<string | number>('HTTP_PORT', values['http-port'], 3333),
    httpToken: settings('HTTP_TOKEN', values['http-token']),
    allowedOrigins: settings('ALLOWED_ORIGINS', values['allowed-origins'], ''),
    oscSendHost: settings('OSC_SEND_HOST', values['osc-send-host'], '127.0.0.1'),
    oscSendPort: settings<string | number>('OSC_SEND_PORT', values['osc-send-port'], 9000),
    oscReceiveHost: settings('OSC_RECEIVE_HOST', values['osc-receive-host'], '127.0.0.1'),
    oscReceivePort: settings('OSC_RECEIVE_PORT', values['osc-receive-port']),
    noOscQuery: settings('NO_OSCQUERY', values['no-oscquery'], false),
    oscqueryHttpPort: settings<string | number>('OSCQUERY_HTTP_PORT', values['oscquery-http-port'], 0),
    allowLanOscQuery: settings('ALLOW_LAN_OSCQUERY', values['allow-lan-oscquery'], false),
    vrcUserId: settings('VRC_USER_ID', values['vrc-user-id']),
    noLocalConfig: settings('NO_LOCAL_CONFIG', values['no-local-config'], false),
    oscConfigDir: settings('OSC_CONFIG_DIR', values['osc-config-dir']),
    noMcpApp: settings('NO_MCP_APP', values['no-mcp-app'], false),
    appHtml: settings('APP_HTML', values['app-html']),
    allowRawOsc: settings('ALLOW_RAW_OSC', values['allow-raw-osc'], false),
    rawOscPrefixes: settings('RAW_OSC_PREFIXES', values['raw-osc-prefixes'], defaultPrefixes),
    chatboxDraftByDefault: settings('CHATBOX_DRAFT_BY_DEFAULT', values['chatbox-draft-by-default'], false),
    logLevel: values.debug ? 'debug' : settings('LOG_LEVEL', values['log-level'], env.LOG_LEVEL ?? 'info'),
    logFile: settings('LOG_FILE', values['log-file']),
  });
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map(issue => issue.path[0]))];
    throw new Error(`Invalid configuration for ${fields.join(', ')}. Ports must be integers from 0 to 65535. See --help.`);
  }
  if (result.data.transport === 'http' && !isLoopbackHost(result.data.httpHost) && !result.data.httpToken) {
    throw new Error('--http-token is required for a non-loopback HTTP host.');
  }
  return { ...result.data, help, version };
}
