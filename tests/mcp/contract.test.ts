import { describe, expect, it } from 'vitest';
import { connectInMemory, createRuntime } from '../helpers/fixtures.js';

const standardTools = [
  'change_avatar', 'control_camera_dolly', 'control_user_camera', 'get_connection_status', 'get_current_avatar',
  'list_avatar_parameters', 'list_local_avatars', 'look_avatar', 'move_avatar', 'send_chatbox_message',
  'set_avatar_emote', 'set_avatar_parameters', 'set_chatbox_typing', 'set_input_axis', 'set_osc_tracker',
  'stop_all_inputs', 'trigger_input_button',
];
const readOnlyTools = ['get_connection_status', 'get_current_avatar', 'list_avatar_parameters', 'list_local_avatars'];
const idempotentTools = ['set_avatar_emote', 'set_avatar_parameters', 'set_chatbox_typing', 'set_input_axis', 'stop_all_inputs'];
const openWorldTools = ['send_chatbox_message', 'set_chatbox_typing', 'send_osc_message'];

describe('MCP tool contract', () => {
  it.each([false, true])('lists all schemas and annotations with raw OSC enabled=%s', async allowRaw => {
    const client = await connectInMemory(createRuntime('--no-local-config', ...(allowRaw ? ['--allow-raw-osc'] : [])));
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(
      (allowRaw ? [...standardTools, 'send_osc_message'] : [...standardTools]).sort(),
    );
    for (const tool of tools) {
      expect(tool.title).toBeTruthy();
      expect(tool.description).toBeTruthy();
      expect(tool.inputSchema).toMatchObject({ type: 'object' });
      expect(tool.outputSchema).toMatchObject({ type: 'object' });
      expect(tool.annotations).toMatchObject({
        readOnlyHint: readOnlyTools.includes(tool.name),
        destructiveHint: false,
        idempotentHint: idempotentTools.includes(tool.name),
        openWorldHint: openWorldTools.includes(tool.name),
      });
    }
  });

  it('returns tool errors for input validation and failed operations', async () => {
    const runtime = createRuntime('--no-local-config');
    const client = await connectInMemory(runtime);
    await client.listTools();
    const invalid = await client.callTool({ name: 'move_avatar', arguments: { direction: 'left', duration: 10.01 } });
    expect(invalid.isError).toBe(true);
    expect(invalid.content).toEqual([{ type: 'text', text: expect.stringMatching(/duration/i) }]);

    const invalidDolly = await client.callTool({ name: 'control_camera_dolly', arguments: { action: 'import' } });
    expect(invalidDolly).toMatchObject({
      isError: true, structuredContent: { error: expect.stringMatching(/filePath is required/) },
      content: [{ type: 'text', text: expect.stringMatching(/filePath is required/) }],
    });

    const disconnected = await client.callTool({ name: 'set_input_axis', arguments: { axis: 'Vertical', value: 1 } });
    expect(disconnected).toMatchObject({ isError: true, structuredContent: { error: expect.stringMatching(/not running/) } });
    await expect(runtime.shutdown()).resolves.toBeUndefined();
  });
});
