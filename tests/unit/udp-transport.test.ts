import { createSocket, type Socket } from 'node:dgram';
import { afterEach, describe, expect, it } from 'vitest';
import { OscUdpTransport } from '../../src/osc/udp-transport.js';

describe('OSC UDP receive port', () => {
  const sockets: Socket[] = [];
  const transports: OscUdpTransport[] = [];

  afterEach(async () => {
    await Promise.all(transports.splice(0).map(transport => transport.stop()));
    await Promise.all(sockets.splice(0).map(socket => new Promise<void>(resolve => socket.close(resolve))));
  });

  async function occupyPort(): Promise<number> {
    const socket = createSocket('udp4');
    sockets.push(socket);
    await new Promise<void>(resolve => socket.bind(0, '127.0.0.1', resolve));
    return socket.address().port;
  }

  function transport(oscReceivePort: number, oscReceivePortFallback: boolean): OscUdpTransport {
    const created = new OscUdpTransport({
      oscReceiveHost: '127.0.0.1', oscReceivePort, oscSendHost: '127.0.0.1', oscSendPort: 9,
      oscReceivePortFallback,
    });
    transports.push(created);
    return created;
  }

  it('falls back to an OS-assigned port when the default port is taken', async () => {
    const taken = await occupyPort();
    const udp = transport(taken, true);
    const port = await udp.start();
    expect(port).toBeGreaterThan(0);
    expect(port).not.toBe(taken);
    expect(udp.boundPort).toBe(port);
    await expect(udp.send('/chatbox/typing', [{ type: 'F' }])).resolves.toBeGreaterThan(0);
  });

  it('fails when an explicitly selected port is taken', async () => {
    const udp = transport(await occupyPort(), false);
    await expect(udp.start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(udp.boundPort).toBeUndefined();
  });
});
