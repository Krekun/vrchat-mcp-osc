import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import type { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { isLoopbackHost, type CliConfig } from '../config/cli.js';
import { logger } from '../utils/logger.js';

interface TransportHandle { close(): Promise<void> }
type ServerFactory = () => McpServer;

export async function startStdioTransport(createMcp: ServerFactory, onClose: () => void): Promise<TransportHandle> {
  const mcp = createMcp();
  mcp.server.onclose = onClose;
  try {
    await mcp.connect(new StdioServerTransport());
    return { close: () => mcp.close() };
  } catch (error) {
    await mcp.close();
    throw error;
  }
}

interface HttpSession {
  mcp: McpServer;
  transport: NodeStreamableHTTPServerTransport;
  lastUsedAt: number;
  requests: number;
}

const allowedMethods = ['POST', 'GET', 'DELETE'];
const idleSessionMs = 30 * 60 * 1000;
const digest = (token: string) => createHash('sha256').update(token).digest();

function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value && isLoopbackHost(url.hostname);
  } catch { return false; }
}

function respond(response: ServerResponse, status: number, message: string, code = -32000): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message } }));
}

export async function startHttpTransport(config: CliConfig, createMcp: ServerFactory): Promise<TransportHandle & { port: number }> {
  const loopback = isLoopbackHost(config.httpHost);
  if (!loopback && !config.httpToken) throw new Error('A Bearer token is required for a non-loopback HTTP host.');
  const token = config.httpToken ? digest(config.httpToken) : undefined;
  const origins = new Set(config.allowedOrigins);
  const sessions = new Map<string, HttpSession>();
  const open = new Set<HttpSession>();
  let stopping: Promise<void> | undefined;

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { method, headers } = request;
    const origin = headers.origin;
    if (origin !== undefined && !origins.has(origin) && !(loopback && isLoopbackUrl(origin))) {
      return respond(response, 403, 'Origin is not allowed.');
    }
    if (loopback && (!headers.host || !isLoopbackAuthority(headers.host))) {
      return respond(response, 403, 'Host is not allowed.');
    }
    if (token) {
      const supplied = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(headers.authorization ?? '')?.[1] ?? '';
      if (!timingSafeEqual(token, digest(supplied))) {
        response.setHeader('WWW-Authenticate', 'Bearer');
        return respond(response, 401, 'Invalid or missing Bearer token.');
      }
    }
    if (stopping) return respond(response, 503, 'Server is shutting down.');
    const path = (request.url ?? '/').split('?', 1)[0];
    if (path === '/health' && method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{"status":"ok"}');
      return;
    }
    if (path !== '/mcp') return respond(response, 404, 'Not found.');
    if (!method || !allowedMethods.includes(method)) {
      response.setHeader('Allow', allowedMethods.join(', '));
      return respond(response, 405, 'Method not allowed.');
    }
    const sessionId = headers['mcp-session-id'];
    if (sessionId !== undefined) {
      const session = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
      if (!session) return respond(response, 404, 'MCP session not found.', -32001);
      session.lastUsedAt = Date.now();
      session.requests++;
      response.once('close', () => {
        session.requests--;
        session.lastUsedAt = Date.now();
      });
      await session.transport.handleRequest(request, response);
      return;
    }
    if (method !== 'POST') return respond(response, 400, 'Mcp-Session-Id is required.');

    const mcp = createMcp();
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: id => { sessions.set(id, session); },
      onsessionclosed: id => { sessions.delete(id); },
    });
    const session: HttpSession = { mcp, transport, lastUsedAt: Date.now(), requests: 0 };
    open.add(session);
    mcp.server.onclose = () => {
      open.delete(session);
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    response.once('close', () => {
      if (!transport.sessionId) void mcp.close().catch(() => logger.debug('Could not close an HTTP MCP request'));
    });
    await mcp.connect(transport);
    await transport.handleRequest(request, response);
  }

  const http = createServer((request, response) => {
    void route(request, response).catch(() => {
      logger.debug('Could not handle an HTTP MCP request');
      if (!response.headersSent) respond(response, 500, 'Internal server error.', -32603);
      else response.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(config.httpPort, config.httpHost, () => {
      http.off('error', reject);
      resolve();
    });
  });
  http.on('error', () => logger.warn('MCP HTTP server error'));
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Could not determine the MCP HTTP port.');
  const timer = setInterval(() => {
    const cutoff = Date.now() - idleSessionMs;
    for (const session of sessions.values()) {
      if (session.lastUsedAt < cutoff && !session.requests) {
        void session.mcp.close().catch(() => logger.debug('Could not close an idle HTTP MCP session'));
      }
    }
  }, 60_000);
  timer.unref();

  async function close(): Promise<void> {
    clearInterval(timer);
    const closed = new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
    http.closeAllConnections();
    const results = await Promise.allSettled([closed, ...Array.from(open, session => session.mcp.close())]);
    if (results.some(result => result.status === 'rejected')) throw new Error('Could not close every MCP HTTP connection.');
  }

  logger.info('MCP HTTP is listening', { port: address.port });
  return { port: address.port, close: () => stopping ??= close() };
}

function isLoopbackAuthority(host: string): boolean {
  // Validate the original hostname so WHATWG URL cannot normalize alternate IPv4 spellings.
  const match = /^(\[[0-9a-f:]+\]|[a-z0-9.]+)(?::\d{1,5})?$/i.exec(host);
  return Boolean(match?.[1] && isLoopbackHost(match[1]));
}
