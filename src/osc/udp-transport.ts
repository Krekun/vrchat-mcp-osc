import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';
import { isIP } from 'node:net';
import { isLoopbackHost } from '../config/cli.js';
import { decodeOscPacket, encodeOscMessage, type OscMessage, type OscTypedArg } from './codec.js';
import { logger } from '../utils/logger.js';

export interface OscUdpOptions {
  oscReceiveHost: string;
  oscReceivePort: number;
  oscSendHost: string;
  oscSendPort: number;
  /** Use an OS-assigned port when the receive port cannot be bound. */
  oscReceivePortFallback?: boolean;
  /** Decides whether a datagram from this source may be processed. Defaults to accepting every source. */
  acceptSource?: (remote: RemoteInfo) => boolean;
}

const isIpv4Loopback = (address: string) => isIP(address) === 4 && address.startsWith('127.');

/**
 * Decides whether an incoming OSC datagram comes from a trusted VRChat host. Only the source IP is
 * checked: VRChat sends from ephemeral ports, so the source port cannot be pinned.
 * - Loopback receive host: only IPv4 loopback sources.
 * - Non-loopback receive host: IPv4 loopback, or one of the known VRChat hosts (when IPv4).
 */
export function isAllowedOscSource(address: string, receiveHost: string, trustedHosts: readonly string[]): boolean {
  if (isIpv4Loopback(address)) return true;
  if (isLoopbackHost(receiveHost)) return false;
  return trustedHosts.some(host => isIP(host) === 4 && host === address);
}

export class OscUdpTransport {
  private socket?: Socket;
  private starting?: Promise<number>;
  private stopping?: Promise<void>;
  boundPort?: number;

  constructor(private readonly options: OscUdpOptions,
    private readonly onMessage: (message: OscMessage, remote: RemoteInfo) => void = () => {}) {}

  start(): Promise<number> {
    if (this.stopping) return this.stopping.then(() => this.start());
    if (this.starting) return this.starting;
    this.starting = this.open().catch((error: unknown) => {
      this.starting = undefined;
      throw error;
    });
    return this.starting;
  }

  private async open(): Promise<number> {
    const { oscReceivePort, oscReceivePortFallback } = this.options;
    try {
      return await this.bind(oscReceivePort);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Windows reports EACCES for ports held exclusively or reserved by the system.
      if (!oscReceivePortFallback || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw error;
      logger.warn('The default OSC receive port is unavailable; VRChat updates may not arrive', { port: oscReceivePort });
      return this.bind(0);
    }
  }

  private async bind(port: number): Promise<number> {
    const socket = createSocket('udp4');
    this.socket = socket;
    socket.on('error', () => logger.warn('OSC UDP socket error'));
    socket.on('message', (packet, remote) => {
      try {
        if (this.options.acceptSource && !this.options.acceptSource(remote)) {
          logger.debug('Dropped an OSC packet from an untrusted source', { bytes: packet.length });
          return;
        }
        for (const message of decodeOscPacket(packet)) this.onMessage(message, remote);
      } catch {
        logger.debug('Could not process incoming OSC packet', { bytes: packet.length });
      }
    });
    return new Promise<number>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(port, this.options.oscReceiveHost, () => {
        socket.off('error', reject);
        this.boundPort = socket.address().port;
        resolve(this.boundPort);
      });
    }).catch(async (error: unknown) => {
      await this.closeSocket(socket);
      this.socket = undefined;
      throw error;
    });
  }

  async send(address: string, args: readonly OscTypedArg[], targetHost = this.options.oscSendHost,
    targetPort = this.options.oscSendPort): Promise<number> {
    if (this.stopping || !this.starting) throw new Error('OSC UDP transport is not running.');
    await this.starting;
    const socket = this.socket;
    if (this.stopping || !socket) throw new Error('OSC UDP transport is stopping.');
    const packet = encodeOscMessage(address, args);
    return new Promise((resolve, reject) => {
      socket.send(packet, targetPort, targetHost, (error, bytes) => {
        if (error) reject(error);
        else resolve(bytes);
      });
    });
  }

  stop(): Promise<void> {
    return this.stopping ??= this.stopSocket().finally(() => { this.stopping = undefined; });
  }

  private async stopSocket(): Promise<void> {
    await this.starting?.catch(() => undefined);
    if (this.socket) await this.closeSocket(this.socket);
    this.socket = undefined;
    this.starting = undefined;
    this.boundPort = undefined;
  }

  private async closeSocket(socket: Socket): Promise<void> {
    try {
      await new Promise<void>(resolve => socket.close(resolve));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_SOCKET_DGRAM_NOT_RUNNING') throw error;
    } finally {
      socket.removeAllListeners();
    }
  }
}
