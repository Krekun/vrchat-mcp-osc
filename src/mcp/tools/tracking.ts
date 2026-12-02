import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { OscTypedArg } from '../../osc/codec.js';
import type { OscSender } from '../../state/vrc-state.js';
import { floatSchema, registerTool, vectorSchema } from './tool.js';

const targetSchema = z.union([z.number().int().min(1).max(8), z.literal('head')]);

/** Largest Unified Expressions blob accepted, keeping the whole OSC packet inside one safe UDP datagram. */
export const maxFaceTrackingBlobBytes = 60_000;

const eyeLookSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('centerPitchYaw'), pitch: floatSchema, yaw: floatSchema })
    .describe('/tracking/eye/CenterPitchYaw: combined gaze pitch and yaw in degrees'),
  z.object({ mode: z.literal('centerPitchYawDist'), pitch: floatSchema, yaw: floatSchema, distance: floatSchema.nonnegative() })
    .describe('/tracking/eye/CenterPitchYawDist: combined gaze in degrees with focus distance in meters'),
  z.object({ mode: z.literal('centerVec'), x: floatSchema, y: floatSchema, z: floatSchema })
    .describe('/tracking/eye/CenterVec: normalized combined gaze direction'),
  z.object({ mode: z.literal('centerVecFull'), x: floatSchema, y: floatSchema, z: floatSchema })
    .describe('/tracking/eye/CenterVecFull: combined gaze vector whose length is the focus distance in meters'),
  z.object({ mode: z.literal('leftRightPitchYaw'), leftPitch: floatSchema, leftYaw: floatSchema, rightPitch: floatSchema, rightYaw: floatSchema })
    .describe('/tracking/eye/LeftRightPitchYaw: per-eye pitch and yaw in degrees'),
  z.object({ mode: z.literal('leftRightVec'), left: vectorSchema, right: vectorSchema })
    .describe('/tracking/eye/LeftRightVec: per-eye normalized gaze directions'),
]);
type EyeLook = z.output<typeof eyeLookSchema>;

function eyeLookMessage(look: EyeLook): [address: string, values: number[]] {
  switch (look.mode) {
    case 'centerPitchYaw': return ['/tracking/eye/CenterPitchYaw', [look.pitch, look.yaw]];
    case 'centerPitchYawDist': return ['/tracking/eye/CenterPitchYawDist', [look.pitch, look.yaw, look.distance]];
    case 'centerVec': return ['/tracking/eye/CenterVec', [look.x, look.y, look.z]];
    case 'centerVecFull': return ['/tracking/eye/CenterVecFull', [look.x, look.y, look.z]];
    case 'leftRightPitchYaw': return ['/tracking/eye/LeftRightPitchYaw', [look.leftPitch, look.leftYaw, look.rightPitch, look.rightYaw]];
    case 'leftRightVec': return ['/tracking/eye/LeftRightVec', [look.left.x, look.left.y, look.left.z, look.right.x, look.right.y, look.right.z]];
  }
}

const floats = (values: readonly number[]): OscTypedArg[] => values.map(value => ({ type: 'f', value }));

export function registerTrackingTools(server: McpServer, send: OscSender): void {
  registerTool(server, 'set_osc_tracker', {
    title: 'Set OSC tracker pose',
    description: 'Send position in meters and/or Euler rotation in degrees for a tracker or the head alignment reference.',
    inputSchema: z.object({ target: targetSchema, position: vectorSchema.optional(), rotation: vectorSchema.optional() }),
    outputSchema: z.object({ target: targetSchema, addresses: z.array(z.string()), bytes: z.number() }),
  }, async ({ target, position, rotation }, { mcpReq }) => {
    if (!position && !rotation) throw new Error('Specify a tracker position or rotation.');
    let bytes = 0;
    const addresses: string[] = [];
    for (const [endpoint, vector] of [['position', position], ['rotation', rotation]] as const) {
      if (!vector) continue;
      mcpReq.signal.throwIfAborted();
      const address = `/tracking/trackers/${target}/${endpoint}`;
      bytes += await send(address, floats([vector.x, vector.y, vector.z]));
      addresses.push(address);
    }
    return { target, addresses, bytes };
  });

  registerTool(server, 'set_osc_eye_tracking', {
    title: 'Set OSC eye tracking',
    description: 'Send eyelid closure (/tracking/eye/EyesClosedAmount, 0 open to 1 closed) and/or gaze through one of ' +
      'the six VRChat /tracking/eye look endpoints, selected by eyeLook.mode.',
    inputSchema: z.object({
      eyesClosedAmount: floatSchema.min(0).max(1).optional().describe('0 = fully open, 1 = fully closed'),
      eyeLook: eyeLookSchema.optional(),
    }),
    outputSchema: z.object({ addresses: z.array(z.string()), bytes: z.number() }),
    annotations: { idempotentHint: true },
  }, async ({ eyesClosedAmount, eyeLook }, { mcpReq }) => {
    if (eyesClosedAmount === undefined && !eyeLook) throw new Error('Specify eyesClosedAmount or eyeLook.');
    const messages: [string, number[]][] = [];
    if (eyesClosedAmount !== undefined) messages.push(['/tracking/eye/EyesClosedAmount', [eyesClosedAmount]]);
    if (eyeLook) messages.push(eyeLookMessage(eyeLook));
    let bytes = 0;
    const addresses: string[] = [];
    for (const [address, values] of messages) {
      mcpReq.signal.throwIfAborted();
      bytes += await send(address, floats(values));
      addresses.push(address);
    }
    return { addresses, bytes };
  });

  registerTool(server, 'set_osc_face_tracking', {
    title: 'Set OSC face tracking',
    description: 'Send a Base64-encoded Unified Expressions blob to /tracking/face/v1 for avatars with native face tracking ' +
      `(see get_current_avatar fullFaceTracking). The decoded blob must be 1 to ${maxFaceTrackingBlobBytes} bytes.`,
    inputSchema: z.object({ data: z.base64().describe('Base64-encoded Unified Expressions blob for /tracking/face/v1') }),
    outputSchema: z.object({ address: z.string(), blobBytes: z.number(), bytes: z.number() }),
    annotations: { idempotentHint: true },
  }, async ({ data }) => {
    const blob = Buffer.from(data, 'base64');
    if (blob.length === 0) throw new Error('The face tracking blob is empty.');
    if (blob.length > maxFaceTrackingBlobBytes) {
      throw new Error(`The face tracking blob exceeds ${maxFaceTrackingBlobBytes} bytes.`);
    }
    const address = '/tracking/face/v1';
    const bytes = await send(address, [{ type: 'b', value: blob }]);
    return { address, blobBytes: blob.length, bytes };
  });
}
