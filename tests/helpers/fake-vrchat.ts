import { createSocket, type RemoteInfo } from 'node:dgram';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { decodeOscPacket, encodeOscMessage, type OscMessage } from '../../src/osc/codec.js';

interface QueryNode {
  FULL_PATH?: string;
  TYPE?: string;
  VALUE?: unknown[];
  ACCESS?: number;
  RANGE?: unknown[];
  CONTENTS?: Record<string, QueryNode>;
}

export function avatarTree(id = 'avtr_initial', name = 'Initial avatar', parameters: QueryNode['CONTENTS'] = {}) {
  return {
    FULL_PATH: '/',
    CONTENTS: {
      avatar: { CONTENTS: {
        change: { TYPE: 's', VALUE: [id], ACCESS: 3 },
        name: { TYPE: 's', VALUE: [name], ACCESS: 1 },
        parameters: { CONTENTS: parameters },
      } },
      usercamera: { CONTENTS: { Mode: { TYPE: 'i', VALUE: [1], ACCESS: 3 } } },
    },
  } satisfies QueryNode;
}

interface RecordedMessage extends OscMessage {
  remote: RemoteInfo;
}

const host = '127.0.0.1';

export async function startFakeVrchat(initialTree: QueryNode = avatarTree()) {
  const udp = createSocket('udp4');
  const received: RecordedMessage[] = [];
  const errors: Error[] = [];
  const queryRequests: string[] = [];
  const pendingEchoes = new Set<Promise<void>>();
  let echo: (message: OscMessage) => boolean = () => false;
  let tree = initialTree;
  let responseOverride: { status: number; body: string } | undefined;

  function findNode(path: string): QueryNode | undefined {
    function visit(node: QueryNode, inferredPath: string): QueryNode | undefined {
      const fullPath = node.FULL_PATH ?? inferredPath;
      if (fullPath === path) return node;
      for (const [name, child] of Object.entries(node.CONTENTS ?? {})) {
        const found = visit(child, fullPath.replace(/\/$/, '') + '/' + name);
        if (found) return found;
      }
    }
    return visit(tree, '/');
  }

  const http = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    queryRequests.push(url.pathname + url.search);
    if (url.pathname === '/' && !url.search && responseOverride) {
      response.writeHead(responseOverride.status, { 'Content-Type': 'application/json' }).end(responseOverride.body);
      return;
    }
    const payload = url.pathname === '/' && url.searchParams.has('HOST_INFO') ? {
      NAME: 'VRChat-Client-Test', OSC_IP: host, OSC_PORT: udp.address().port, OSC_TRANSPORT: 'UDP',
      EXTENSIONS: { ACCESS: true, VALUE: true, RANGE: true },
    } : findNode(url.pathname);
    response.writeHead(payload ? 200 : 404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(payload ?? { error: 'Not found' }));
  });
  let udpBound = false;
  let closing: Promise<void> | undefined;

  function sendPacket(packet: Buffer, port: number, address = host): Promise<void> {
    return new Promise((resolve, reject) => udp.send(packet, port, address, error => {
      if (error) reject(error);
      else resolve();
    }));
  }

  function push(port: number, { address, args }: OscMessage, targetHost = host): Promise<void> {
    return sendPacket(encodeOscMessage(address, args), port, targetHost);
  }

  function close(): Promise<void> {
    return closing ??= (async () => {
      udp.removeAllListeners('message');
      await Promise.all(pendingEchoes);
      await Promise.all([
        udpBound ? new Promise<void>(resolve => udp.close(resolve)) : undefined,
        http.listening ? new Promise<void>((resolve, reject) => {
          http.close(error => error ? reject(error) : resolve());
          http.closeAllConnections();
        }) : undefined,
      ]);
    })();
  }

  udp.on('message', (packet, remote) => {
    try {
      for (const message of decodeOscPacket(packet)) {
        received.push({ ...message, remote });
        if (!echo(message)) continue;
        const sending = push(remote.port, message, remote.address)
          .catch((error: Error) => { errors.push(error); })
          .finally(() => { pendingEchoes.delete(sending); });
        pendingEchoes.add(sending);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
  });
  udp.on('error', error => errors.push(error));
  http.on('error', error => errors.push(error));

  try {
    await once(udp.bind(0, host), 'listening');
    udpBound = true;
    await once(http.listen(0, host), 'listening');
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Fake OSCQuery has no TCP port.');
    const port = udp.address().port;
    return {
      received, errors, queryRequests, port, baseUrl: new URL('http://' + host + ':' + address.port),
      peer: { baseUrl: 'http://' + host + ':' + address.port, oscHost: host, oscPort: port },
      setTree(next: QueryNode) { tree = next; },
      setEcho(predicate: typeof echo) { echo = predicate; },
      overrideRoot(status: number, body: string) { responseOverride = { status, body }; },
      sendPacket, push, close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
