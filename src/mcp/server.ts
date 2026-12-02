import { McpServer } from '@modelcontextprotocol/server';
import type { CliConfig } from '../config/cli.js';
import { OscQueryService } from '../osc/oscquery.js';
import { isAllowedOscSource, OscUdpTransport } from '../osc/udp-transport.js';
import { InputController } from '../state/input-controller.js';
import { ChatboxLimiter } from '../state/chatbox-limiter.js';
import { VrcState } from '../state/vrc-state.js';
import { logger } from '../utils/logger.js';
import { registerMcpApp } from './app.js';
import { registerResources } from './resources.js';
import { registerTools } from './tools/index.js';

export const serverVersion = '2.1.0';

export class VrchatMcpServer {
  readonly state: VrcState;
  readonly input: InputController;
  private readonly chatbox = new ChatboxLimiter();
  private readonly udp: OscUdpTransport;
  private query?: OscQueryService;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;

  constructor(private readonly config: CliConfig) {
    this.udp = new OscUdpTransport({
      ...config,
      // Packets from other LAN hosts could otherwise spoof avatar, camera and parameter state.
      acceptSource: remote => isAllowedOscSource(remote.address, config.oscReceiveHost,
        [config.oscSendHost, this.state.getStatus().vrcOscHost]),
    }, message => this.state.receive(message));
    this.state = new VrcState(config, this.udp.send.bind(this.udp));
    this.input = new InputController(this.state.sendOsc.bind(this.state), () => this.state.pinOscSender());
  }

  createMcpServer(): McpServer {
    const mcp = new McpServer({ name: 'vrchat-mcp-osc', version: serverVersion });
    registerTools(mcp, this.config, this.state, this.input, this.chatbox, () => this.refreshDiscovery());
    registerResources(mcp, this.state);
    if (!this.config.noMcpApp) registerMcpApp(mcp, this.config, this.state);
    mcp.server.onerror = () => logger.debug('MCP protocol error');
    return mcp;
  }

  start(): Promise<void> {
    if (this.stopping) return Promise.reject(new Error('The VRChat server is shutting down.'));
    return this.starting ??= this.startOsc();
  }

  private async startOsc(): Promise<void> {
    const port = await this.udp.start();
    if (this.stopping) return;
    this.state.setListenPort(port);
    void this.state.refreshAvatar();
    if (!this.config.noOscQuery) {
      const query = this.query = new OscQueryService({
        listenHost: this.config.oscReceiveHost, udpPort: port, httpPort: this.config.oscqueryHttpPort,
        oscSendPort: this.config.oscSendPort, allowLan: this.config.allowLanOscQuery,
      }, peer => { void this.state.setOscQueryPeer(peer); });
      const queryPort = await query.start();
      if (!this.stopping) this.state.setOscQueryHttpPort(queryPort);
    }
    if (!this.stopping) logger.info('VRChat OSC is listening', { port });
  }

  async refreshDiscovery(): Promise<void> { await this.query?.refreshDiscovery(); }

  shutdown(): Promise<void> { return this.stopping ??= this.stopOsc(); }

  private async stopOsc(): Promise<void> {
    await this.starting?.catch(() => undefined);
    try {
      const results = await Promise.allSettled([this.input.close(), this.query?.stop(), this.state.stop()]);
      if (results.some(result => result.status === 'rejected')) throw new Error('Could not shut down every VRChat OSC component.');
    } finally {
      await this.udp.stop();
    }
  }
}
