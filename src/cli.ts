#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseCliArgs, type CliOptions } from './config/cli.js';
import { VrchatMcpServer, serverVersion } from './mcp/server.js';
import { startHttpTransport, startStdioTransport } from './mcp/transports.js';
import { logger } from './utils/logger.js';

const help = `Usage: vrchat-mcp-osc [options]

  --transport <stdio|http>
  --http-host <host>
  --http-port <port>
  --http-token <token>
  --allowed-origins <csv>
  --osc-send-host <ip>
  --osc-send-port <port>
  --osc-receive-host <ip>
  --osc-receive-port <port>
  --no-oscquery
  --oscquery-http-port <port>
  --allow-lan-oscquery
  --vrc-user-id <usr_...>
  --no-local-config
  --osc-config-dir <path>
  --no-mcp-app
  --app-html <path>
  --allow-raw-osc
  --raw-osc-prefixes <csv>
  --chatbox-draft-by-default
  --log-level <error|warn|info|debug>
  --debug
  --log-file <path>
  -h, --help
  -v, --version

Environment variables use the VRCHAT_MCP_ prefix, with option names in uppercase
and underscores, for example VRCHAT_MCP_TRANSPORT. LOG_LEVEL is also supported.
`;

export async function runCli(args?: string[], env?: NodeJS.ProcessEnv): Promise<number> {
  let config: CliOptions;
  try {
    config = parseCliArgs(args, env);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Invalid configuration.'}\n`);
    return 1;
  }
  if (config.help || config.version) {
    process.stdout.write(config.help ? help : `${serverVersion}\n`);
    return 0;
  }

  logger.configure(config);
  const runtime = new VrchatMcpServer(config);
  const createMcp = runtime.createMcpServer.bind(runtime);
  let connecting: ReturnType<typeof startStdioTransport> | undefined;
  let closing: Promise<void> | undefined;
  return new Promise<number>(resolve => {
    function shutdown(code: number): void {
      closing ??= (async () => {
        const results = await Promise.allSettled([
          connecting?.then(handle => handle.close(), () => undefined),
          runtime.shutdown(),
        ]);
        if (results.some(result => result.status === 'rejected')) logger.warn('Some server components reported shutdown errors');
        await logger.close();
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        process.stdin.off('end', stop);
        process.stdin.off('close', stop);
        resolve(code);
      })();
    }
    const stop = () => shutdown(0);
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    if (config.transport === 'stdio') {
      process.stdin.once('end', stop);
      process.stdin.once('close', stop);
      connecting = startStdioTransport(createMcp, stop);
    } else {
      connecting = startHttpTransport(config, createMcp);
    }
    void connecting.then(async () => {
      if (!closing) await runtime.start();
    }).catch((error: unknown) => {
      if (closing) return;
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const reason = code === 'EADDRINUSE' ? 'The configured address is already in use' :
        code === 'EADDRNOTAVAIL' ? 'The configured bind address is unavailable' : 'Could not start the VRChat MCP server';
      logger.error(reason);
      shutdown(1);
    });
  });
}

function isEntryPoint(entry: string | undefined): boolean {
  if (!entry) return false;
  try { return pathToFileURL(realpathSync(entry)).href === import.meta.url; }
  catch { return false; }
}

if (isEntryPoint(process.argv[1])) {
  void runCli().then(code => process.exit(code));
}
