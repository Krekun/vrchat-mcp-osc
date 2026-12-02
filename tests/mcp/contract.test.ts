import { describe, expect, it } from 'vitest';
import { panelUri } from '../../src/mcp/app.js';
import { connectInMemory, createRuntime } from '../helpers/fixtures.js';

const standardTools = [
  'change_avatar', 'control_camera_dolly', 'control_user_camera', 'get_connection_status', 'get_current_avatar',
  'list_avatar_parameters', 'list_local_avatars', 'look_avatar', 'move_avatar', 'refresh_oscquery', 'send_chatbox_message',
  'set_avatar_emote', 'set_avatar_parameters', 'set_chatbox_typing', 'set_input_axis', 'set_osc_eye_tracking',
  'set_osc_face_tracking', 'set_osc_tracker', 'stop_all_inputs', 'trigger_input_button',
];
const appTools = ['open_vrchat_panel', 'ui_get_panel_state'];
const readOnlyTools = ['get_connection_status', 'get_current_avatar', 'list_avatar_parameters', 'list_local_avatars',
  'refresh_oscquery', ...appTools];
const idempotentTools = ['refresh_oscquery', 'set_avatar_emote', 'set_avatar_parameters', 'set_chatbox_typing', 'set_input_axis',
  'set_osc_eye_tracking', 'set_osc_face_tracking', 'stop_all_inputs'];
const openWorldTools = ['send_chatbox_message', 'set_chatbox_typing', 'send_osc_message'];

describe('MCP tool contract', () => {
  it.each([[true, false], [true, true], [false, false], [false, true]])('lists the contract with App=%s and raw OSC=%s', async (appEnabled, allowRaw) => {
    const client = await connectInMemory(createRuntime('--no-local-config',
      ...(appEnabled ? [] : ['--no-mcp-app']), ...(allowRaw ? ['--allow-raw-osc'] : [])));
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual([
      ...standardTools, ...(appEnabled ? appTools : []), ...(allowRaw ? ['send_osc_message'] : []),
    ].sort());
    const { resources } = await client.listResources();
    expect(resources).toHaveLength(appEnabled ? 7 : 6);
    expect(resources.some(resource => resource.uri === panelUri)).toBe(appEnabled);
    expect((await client.listResourceTemplates()).resourceTemplates).toHaveLength(2);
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
    expect(tools.find(tool => tool.name === 'set_avatar_parameters')?.inputSchema.properties?.expectedAvatarGeneration)
      .toMatchObject({ type: 'integer', minimum: 0 });
    if (appEnabled) {
      expect(tools.find(tool => tool.name === 'open_vrchat_panel')).toMatchObject({
        _meta: { ui: { resourceUri: panelUri } },
        inputSchema: { properties: { tab: { enum: ['avatar', 'camera', 'chatbox', 'status'] } } },
      });
      expect(tools.find(tool => tool.name === 'ui_get_panel_state')).toMatchObject({
        _meta: { ui: { visibility: ['app'] } },
        inputSchema: { properties: { search: { maxLength: 120 }, limit: { minimum: 1, maximum: 100 }, offset: { minimum: 0 } } },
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
