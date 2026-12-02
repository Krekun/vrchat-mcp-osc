import type { McpServer } from '@modelcontextprotocol/server';
import type { CliConfig } from '../../config/cli.js';
import type { ChatboxLimiter } from '../../state/chatbox-limiter.js';
import type { InputController } from '../../state/input-controller.js';
import type { VrcState } from '../../state/vrc-state.js';
import { registerAvatarTools } from './avatar.js';
import { registerCameraTools } from './camera.js';
import { registerChatboxTools } from './chatbox.js';
import { registerInputTools } from './input.js';
import { registerRawOscTools } from './raw-osc.js';
import { registerStatusTools } from './status.js';
import { registerTrackingTools } from './tracking.js';

export function registerTools(server: McpServer, config: CliConfig, state: VrcState, input: InputController, chatbox: ChatboxLimiter,
  refreshDiscovery: () => Promise<void> = () => Promise.resolve()): void {
  const send = state.sendOsc.bind(state);
  registerStatusTools(server, state, refreshDiscovery);
  registerAvatarTools(server, state);
  registerInputTools(server, input);
  registerChatboxTools(server, send, chatbox, config.chatboxDraftByDefault);
  registerCameraTools(server, send);
  registerTrackingTools(server, send);
  if (config.allowRawOsc) registerRawOscTools(server, send, config.rawOscPrefixes);
}
