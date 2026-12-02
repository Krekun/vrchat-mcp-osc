import { setTimeout as sleep } from 'node:timers/promises';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { OscTypedArg } from '../../osc/codec.js';
import type { OscSender } from '../../state/vrc-state.js';
import { floatSchema, oscStringSchema, registerTool, vectorSchema } from './tool.js';

const toggle = z.boolean().optional();
const toggles = z.strictObject({
  ShowUIInCamera: toggle, Lock: toggle, LocalPlayer: toggle, RemotePlayer: toggle, Environment: toggle,
  GreenScreen: toggle, SmoothMovement: toggle, LookAtMe: toggle, AutoLevelRoll: toggle, AutoLevelPitch: toggle,
  Flying: toggle, TriggerTakesPhotos: toggle, DollyPathsStayVisible: toggle, CameraEars: toggle, ShowFocus: toggle,
  Streaming: toggle, RollWhileFlying: toggle, OrientationIsLandscape: toggle,
});
const slider = (description: string) => floatSchema.describe(description).optional();
const sliders = z.strictObject({
  Zoom: slider('FOV zoom in degrees (VRChat range 20 to 150, default 45)'),
  Exposure: slider('Exposure compensation in EV (VRChat range -10 to 4, default 0)'),
  FocalDistance: slider('Depth-of-field focal distance in meters (VRChat range 0 to 10, default 1.5)'),
  Aperture: slider('Depth-of-field aperture f-stop (VRChat range 1.4 to 32, default 15)'),
  Hue: slider('Greenscreen hue in degrees (VRChat range 0 to 360)'),
  Saturation: slider('Greenscreen saturation percentage (VRChat range 0 to 100, default 100)'),
  Lightness: slider('Greenscreen lightness (VRChat 2025.3.3 docs range 0 to 50, percentage-like slider)'),
  LookAtMeXOffset: slider('Look-At-Me horizontal offset (VRChat range -25 to 25)'),
  LookAtMeYOffset: slider('Look-At-Me vertical offset (VRChat range -25 to 25)'),
  FlySpeed: slider('Camera fly speed (VRChat range 0.1 to 15, default 3)'),
  TurnSpeed: slider('Camera turn speed (VRChat range 0.1 to 5)'),
  SmoothingStrength: slider('Camera movement smoothing strength (VRChat range 0.1 to 10)'),
  PhotoRate: slider('Dolly photo capture rate (VRChat range 0.1 to 2)'),
  Duration: slider('Dolly animation duration in seconds (VRChat range 0.1 to 60)'),
});
const modeSchema = z.number().int().min(0).max(6).describe('0 Off, 1 Photo, 2 Stream, 3 Emoji, 4 Multilayer, 5 Print, 6 Drone');
const poseSchema = vectorSchema.extend({ rx: floatSchema, ry: floatSchema, rz: floatSchema });
const cameraActions = z.enum(['Capture', 'CaptureDelayed', 'Close']);
/** Measured against VRChat: commands sent sooner than this after /usercamera/Mode are ignored. */
export const modeSettleMs = 500;
const dollyActions =z.enum(['play', 'stop', 'play_delayed', 'import', 'export', 'export_local']);

export function registerCameraTools(server: McpServer, send: OscSender): void {
  registerTool(server, 'control_user_camera', {
    title: 'Control user camera',
    description: 'Set camera mode, pose, toggles and sliders, then optionally take a photo or close the camera. ' +
      'Settings and actions only take effect while the VRChat camera is open. A mode change adds a short wait before later commands.',
    inputSchema: z.object({ mode: modeSchema.optional(), action: cameraActions.optional(), pose: poseSchema.optional(),
      toggles: toggles.optional(), sliders: sliders.optional() }),
    outputSchema: z.object({ addresses: z.array(z.string()), bytes: z.number() }),
  }, async (input, { mcpReq }) => {
    const commands: Array<[string, OscTypedArg[]]> = [];
    if (input.mode !== undefined) commands.push(['Mode', [{ type: 'i', value: input.mode }]]);
    if (input.pose) {
      const { x, y, z, rx, ry, rz } = input.pose;
      commands.push(['Pose', [x, y, z, rx, ry, rz].map(value => ({ type: 'f', value }))]);
    }
    for (const [name, value] of Object.entries(input.toggles ?? {})) {
      if (value !== undefined) commands.push([name, [{ type: value ? 'T' : 'F' }]]);
    }
    for (const [name, value] of Object.entries(input.sliders ?? {})) {
      if (value !== undefined) commands.push([name, [{ type: 'f', value }]]);
    }
    if (input.action) commands.push([input.action, [{ type: 'T' }]]);
    if (!commands.length) throw new Error('Specify at least one camera setting or action.');
    let bytes = 0;
    const addresses: string[] = [];
    for (const [index, [name, args]] of commands.entries()) {
      mcpReq.signal.throwIfAborted();
      const address = `/usercamera/${name}`;
      bytes += await send(address, args);
      addresses.push(address);
      // VRChat rebuilds the camera after a mode switch and drops commands that arrive before it is ready.
      if (name === 'Mode' && index < commands.length - 1) await sleep(modeSettleMs, undefined, { signal: mcpReq.signal });
    }
    return { addresses, bytes };
  });

  registerTool(server, 'control_camera_dolly', {
    title: 'Control camera dolly',
    description: 'Play, stop, delay, import or export a VRChat camera path. File paths are interpreted by VRChat.',
    inputSchema: z.object({ action: dollyActions, delaySeconds: floatSchema.nonnegative().optional(),
      filePath: oscStringSchema.min(1).optional() }),
    outputSchema: z.object({ action: dollyActions, address: z.string(), bytes: z.number() }),
  }, async ({ action, delaySeconds, filePath }) => {
    let command: string;
    let args: OscTypedArg[];
    switch (action) {
      case 'play': case 'stop':
        command = 'Play';
        args = [{ type: action === 'play' ? 'T' : 'F' }];
        break;
      case 'play_delayed':
        if (delaySeconds === undefined) throw new Error('delaySeconds is required to delay dolly playback.');
        command = 'PlayDelayed';
        args = [{ type: 'f', value: delaySeconds }];
        break;
      case 'import':
        if (filePath === undefined) throw new Error('filePath is required to import a dolly path.');
        command = 'Import';
        args = [{ type: 's', value: filePath }];
        break;
      case 'export': case 'export_local':
        command = action === 'export' ? 'Export' : 'ExportLocal';
        args = filePath === undefined ? [] : [{ type: 's', value: filePath }];
        break;
    }
    const address = `/dolly/${command}`;
    return { action, address, bytes: await send(address, args) };
  });
}
