import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ChatboxLimiter, prepareChatboxMessage } from '../../state/chatbox-limiter.js';
import type { OscSender } from '../../state/vrc-state.js';
import { oscStringSchema, registerTool } from './tool.js';

export function registerChatboxTools(server: McpServer, send: OscSender, limiter: ChatboxLimiter, draftByDefault: boolean): void {
  registerTool(server, 'send_chatbox_message', {
    title: 'Send chatbox message',
    description: 'Send up to 144 characters and 9 lines to the VRChat chatbox or place the message in the draft field.',
    inputSchema: z.object({ message: oscStringSchema, send_immediately: z.boolean().default(!draftByDefault),
      notification: z.boolean().default(true), truncate: z.boolean().default(false) }),
    outputSchema: z.object({ characters: z.number(), lines: z.number(), truncated: z.boolean(),
      send_immediately: z.boolean(), notification: z.boolean(), bytes: z.number() }),
    annotations: { openWorldHint: true },
  }, async ({ message, send_immediately, notification, truncate }) => {
    const { text, characters, lines, truncated } = prepareChatboxMessage(message, truncate);
    limiter.consume();
    const bytes = await send('/chatbox/input', [{ type: 's', value: text }, { type: send_immediately ? 'T' : 'F' },
      { type: notification ? 'T' : 'F' }]);
    return { characters, lines, truncated, send_immediately, notification, bytes };
  });

  registerTool(server, 'set_chatbox_typing', {
    title: 'Set chatbox typing indicator',
    description: 'Show or hide the VRChat chatbox typing indicator.',
    inputSchema: z.object({ typing: z.boolean() }),
    outputSchema: z.object({ typing: z.boolean(), bytes: z.number() }),
    annotations: { openWorldHint: true, idempotentHint: true },
  }, async ({ typing }) => ({ typing, bytes: await send('/chatbox/typing', [{ type: typing ? 'T' : 'F' }]) }));
}
