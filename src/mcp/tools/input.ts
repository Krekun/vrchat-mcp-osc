import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { inputAxes, inputButtons, type InputController } from '../../state/input-controller.js';
import { progress, registerTool } from './tool.js';

const duration = z.number().min(0.05).max(10).describe('Duration in seconds');
const holdResult = z.object({ address: z.string(), interrupted: z.boolean() });

async function withProgress(context: ServerContext, run: () => Promise<z.output<typeof holdResult>>) {
  await progress(context, 0, 1, 'Starting input');
  const result = await run();
  await progress(context, 1, 1, result.interrupted ? 'Input interrupted' : 'Input released');
  return result;
}

export function registerInputTools(server: McpServer, controller: InputController): void {
  registerTool(server, 'move_avatar', {
    title: 'Move avatar',
    description: 'Hold a movement input for the requested duration, then release it.',
    inputSchema: z.object({ direction: z.enum(['forward', 'backward', 'left', 'right']), duration }),
    outputSchema: holdResult,
  }, ({ direction, duration }, context) => withProgress(context, () => controller.move(direction, duration, context.mcpReq.signal)));

  registerTool(server, 'look_avatar', {
    title: 'Look left or right',
    description: 'Hold a look input for the requested duration, then release it.',
    inputSchema: z.object({ direction: z.enum(['left', 'right']), duration }),
    outputSchema: holdResult,
  }, ({ direction, duration }, context) => withProgress(context, () => controller.look(direction, duration, context.mcpReq.signal)));

  registerTool(server, 'set_input_axis', {
    title: 'Set input axis',
    description: 'Set a VRChat input axis. Send zero to return it to neutral.',
    inputSchema: z.object({ axis: z.enum(inputAxes), value: z.number().min(-1).max(1) }),
    outputSchema: z.object({ address: z.string(), value: z.number() }),
    annotations: { idempotentHint: true },
  }, ({ axis, value }, { mcpReq }) => controller.setAxis(axis, value, mcpReq.signal));

  const actionSchema = z.enum(['tap', 'press', 'release']);
  registerTool(server, 'trigger_input_button', {
    title: 'Trigger input button',
    description: 'Tap, press or release a VRChat input button. A tap presses and releases the button automatically.',
    inputSchema: z.object({ button: z.enum(inputButtons), action: actionSchema.default('tap'),
      durationMs: z.number().int().describe('Tap duration in milliseconds, from 50 to 1000').optional() }),
    outputSchema: holdResult.extend({ action: actionSchema }),
  }, ({ button, action, durationMs }, { mcpReq }) => controller.button(button, action, durationMs, mcpReq.signal));

  registerTool(server, 'stop_all_inputs', {
    title: 'Stop all inputs',
    description: 'Interrupt active actions and reset pressed buttons and axes to zero.',
    inputSchema: z.object({}),
    outputSchema: z.object({ resetCount: z.number() }),
    annotations: { idempotentHint: true },
  }, async () => ({ resetCount: await controller.stopAll() }));
}
