import { describe, expect, it } from 'vitest';
import {
  fetchOscQuerySnapshot, isVrSystemAddress, maxPathLength, maxRangeEntries, maxTotalPathBytes, maxTreeDepth, maxTreeNodes,
  maxValueArrayLength, parseOscQueryTree,
} from '../../src/osc/oscquery.js';
import { avatarTree } from '../helpers/fake-vrchat.js';
import { fakeVrchat } from '../helpers/fixtures.js';

describe('OSCQuery snapshots', () => {
  const range = [{ MIN: 0, MAX: 1 }];
  const tree = avatarTree('avtr_eyes', '視線 🙂', {
    FT: { CONTENTS: { v2: { CONTENTS: { EyeLeft: { TYPE: ',f', VALUE: [0.5], ACCESS: 3, RANGE: range } } } } },
    Enabled: { TYPE: 'T', VALUE: [1], ACCESS: 2 },
    Counter: { TYPE: 'i', VALUE: [2], ACCESS: 1 },
    Unavailable: { TYPE: 'f', VALUE: [{}], ACCESS: 0 },
  });

  it('extracts identity, slash-containing names, types, access, ranges and camera values from HTTP', async () => {
    const fake = await fakeVrchat(tree);
    const snapshot = await fetchOscQuerySnapshot(fake.baseUrl);
    expect(snapshot).toMatchObject({ avatarId: 'avtr_eyes', avatarName: '視線 🙂' });
    expect(snapshot.parameters.get('FT/v2/EyeLeft')).toEqual({
      name: 'FT/v2/EyeLeft', address: '/avatar/parameters/FT/v2/EyeLeft', type: 'Float',
      value: 0.5, writable: true, range,
    });
    expect(snapshot.parameters.get('Enabled')).toMatchObject({ type: 'Bool', value: true, writable: true });
    expect(snapshot.parameters.get('Counter')).toMatchObject({ type: 'Int', value: 2, writable: false, range: null });
    expect(snapshot.parameters.get('Unavailable')).toMatchObject({ value: null, writable: false });
    expect(snapshot.cameraParameters.get('/usercamera/Mode')).toMatchObject({ oscType: 'i', value: 1 });
    const info = await fetch(new URL('/?HOST_INFO', fake.baseUrl));
    expect(await info.json()).toMatchObject({ OSC_PORT: fake.port, OSC_TRANSPORT: 'UDP' });
    const node = await fetch(new URL('/avatar/parameters/FT/v2/EyeLeft', fake.baseUrl));
    expect(await node.json()).toEqual({ TYPE: ',f', VALUE: [0.5], ACCESS: 3, RANGE: range });
  });

  it('ignores malformed nodes and supports explicit paths, vectors and missing names', () => {
    const snapshot = parseOscQueryTree({ CONTENTS: {
      bad: null,
      ignored: [],
      a: { FULL_PATH: '/avatar/parameters/Switch', TYPE: 'F', VALUE: [0] },
      b: { FULL_PATH: '/dolly/Position', TYPE: 'fff', VALUE: [1, Infinity, 3], RANGE: 'invalid' },
    } });
    expect(snapshot.avatarName).toBeNull();
    expect(snapshot.parameters.get('Switch')).toMatchObject({ value: false, writable: false });
    expect(snapshot.cameraParameters.get('/dolly/Position')).toMatchObject({ value: [1, null, 3], oscType: 'fff', range: null });
    expect(() => parseOscQueryTree([])).toThrow(/root node/);
  });

  it('reads native face tracking support and VR system poses', () => {
    const pose = { TYPE: 'ffffff', VALUE: [0, 1.6, 0, 0, 90, 0], ACCESS: 1 };
    const snapshot = parseOscQueryTree({ CONTENTS: {
      avatar: { CONTENTS: { avatarfullfacetracking: { TYPE: 'T', VALUE: [true], ACCESS: 1 } } },
      tracking: { CONTENTS: { vrsystem: { CONTENTS: {
        head: { CONTENTS: { pose } }, leftwrist: { CONTENTS: { pose: { ...pose, VALUE: [-0.3, 1, 0.2, 0, 0, 0] } } },
      } } } },
    } });
    expect(snapshot.avatarFullFaceTracking).toBe(true);
    expect([...snapshot.vrSystemParameters.keys()].sort()).toEqual(['/tracking/vrsystem/head/pose', '/tracking/vrsystem/leftwrist/pose']);
    expect(snapshot.vrSystemParameters.get('/tracking/vrsystem/head/pose')).toEqual({
      name: 'head/pose', address: '/tracking/vrsystem/head/pose', type: 'Unknown', value: [0, 1.6, 0, 0, 90, 0], writable: false, range: null,
    });
    expect(isVrSystemAddress('/tracking/vrsystem/head/pose')).toBe(true);
    expect(isVrSystemAddress('/tracking/trackers/1/position')).toBe(false);
    for (const [value, expected] of [[false, false], [0, false], [1, true], ['F', false], ['T', true], ['yes', null]] as const) {
      expect(parseOscQueryTree({ FULL_PATH: '/avatar/avatarfullfacetracking', TYPE: 'T', VALUE: [value] }).avatarFullFaceTracking)
        .toBe(expected);
    }
    expect(parseOscQueryTree({ CONTENTS: {} })).toMatchObject({ avatarFullFaceTracking: null, vrSystemParameters: new Map() });
  });

  it('rejects malformed JSON, invalid roots and failed HTTP requests cleanly', async () => {
    const fake = await fakeVrchat();
    fake.overrideRoot(200, '{broken');
    await expect(fetchOscQuerySnapshot(fake.baseUrl)).rejects.toThrow(SyntaxError);
    fake.overrideRoot(200, 'null');
    await expect(fetchOscQuerySnapshot(fake.baseUrl)).rejects.toThrow(/root node/);
    fake.overrideRoot(503, '{}');
    await expect(fetchOscQuerySnapshot(fake.baseUrl)).rejects.toThrow('HTTP 503');
  });
});

describe('OSCQuery tree bounds', () => {
  const chain = (depth: number) => {
    let node: Record<string, unknown> = { TYPE: 'f', VALUE: [1] };
    for (let level = depth; level > 0; level--) node = { CONTENTS: { [`n${level}`]: node } };
    return node;
  };
  const wide = (children: number) => ({
    CONTENTS: Object.fromEntries(Array.from({ length: children }, (_, index) => [`p${index}`, { TYPE: 'f', VALUE: [0] }])),
  });

  it('accepts trees exactly at the node, depth, VALUE and RANGE limits', () => {
    expect(() => parseOscQueryTree(chain(maxTreeDepth))).not.toThrow();
    expect(() => parseOscQueryTree(wide(maxTreeNodes - 1))).not.toThrow();
    const snapshot = parseOscQueryTree({ CONTENTS: { avatar: { CONTENTS: { parameters: { CONTENTS: {
      Vector: { TYPE: 'f'.repeat(maxValueArrayLength), VALUE: Array(maxValueArrayLength).fill(0.5),
        RANGE: Array(maxRangeEntries).fill({ MIN: 0, MAX: 1 }) },
    } } } } } });
    expect(snapshot.parameters.get('Vector')?.value).toHaveLength(maxValueArrayLength);
    expect(snapshot.parameters.get('Vector')?.range).toHaveLength(maxRangeEntries);
  });

  it('rejects trees with too many nodes', () => {
    expect(() => parseOscQueryTree(wide(maxTreeNodes))).toThrow(/exceeded 4096 nodes/);
    // Nodes are counted across every level, not only per CONTENTS object.
    const nested = { CONTENTS: Object.fromEntries(Array.from({ length: 64 }, (_, outer) => [`g${outer}`, wide(64)])) };
    expect(() => parseOscQueryTree(nested)).toThrow(/nodes/);
    // Malformed children still count, so a huge CONTENTS of junk cannot bypass the limit.
    const junk = { CONTENTS: Object.fromEntries(Array.from({ length: maxTreeNodes }, (_, index) => [`j${index}`, null])) };
    expect(() => parseOscQueryTree(junk)).toThrow(/nodes/);
  });

  it('rejects trees deeper than the maximum depth', () => {
    expect(() => parseOscQueryTree(chain(maxTreeDepth + 1))).toThrow(/maximum depth of 32/);
    expect(() => parseOscQueryTree(chain(1000))).toThrow(/maximum depth/);
  });

  it('rejects oversized VALUE and RANGE arrays on any node', () => {
    expect(() => parseOscQueryTree({ CONTENTS: { a: { FULL_PATH: '/avatar/parameters/A', TYPE: 'f',
      VALUE: Array(maxValueArrayLength + 1).fill(0) } } })).toThrow(/VALUE array exceeded 64/);
    expect(() => parseOscQueryTree({ VALUE: Array(100_000).fill(0) })).toThrow(/VALUE/);
    expect(() => parseOscQueryTree({ CONTENTS: { a: { FULL_PATH: '/dolly/Zoom', TYPE: 'f', VALUE: [0],
      RANGE: Array(maxRangeEntries + 1).fill({ MIN: 0 }) } } })).toThrow(/RANGE array exceeded 16/);
  });

  it('bounds individual OSC address lengths from FULL_PATH and CONTENTS keys', () => {
    const okName = 'n'.repeat(maxPathLength - '/avatar/parameters/'.length);
    expect(parseOscQueryTree({ CONTENTS: { a: { FULL_PATH: `/avatar/parameters/${okName}`, TYPE: 'f', VALUE: [1] } } })
      .parameters.has(okName)).toBe(true);
    expect(() => parseOscQueryTree({ CONTENTS: { a: { FULL_PATH: `/avatar/parameters/${okName}x`, TYPE: 'f', VALUE: [1] } } }))
      .toThrow(/path exceeded 512 bytes/);
    expect(() => parseOscQueryTree({ CONTENTS: { ['k'.repeat(maxPathLength)]: { TYPE: 'f', VALUE: [1] } } }))
      .toThrow(/path exceeded 512 bytes/);
    // Long derived paths are rejected before the child string is built, even for malformed children.
    expect(() => parseOscQueryTree({ CONTENTS: { ['k'.repeat(1_000_000)]: null } })).toThrow(/path exceeded/);
  });

  it('bounds cumulative expanded path bytes against long-parent amplification', () => {
    // A ~500 character parent with ~600 one-letter children is tiny JSON but ~300 KB of expanded addresses.
    const parent = `/avatar/parameters/${'p'.repeat(480)}`;
    const children = Object.fromEntries(Array.from({ length: 600 }, (_, index) => [index.toString(36), { TYPE: 'f', VALUE: [0] }]));
    const tree = { CONTENTS: { a: { FULL_PATH: parent, CONTENTS: children } } };
    expect(JSON.stringify(tree).length).toBeLessThan(32 * 1024);
    expect(() => parseOscQueryTree(tree)).toThrow(/paths exceeded 262144 bytes in total/);
    // Explicit FULL_PATH values are counted too.
    const explicit = { CONTENTS: Object.fromEntries(Array.from({ length: 600 }, (_, index) =>
      [`c${index}`, { FULL_PATH: `${parent}/${index}`, TYPE: 'f', VALUE: [0] }])) };
    expect(() => parseOscQueryTree(explicit)).toThrow(/in total/);
    // Realistic trees stay well within the budget.
    expect(maxTotalPathBytes).toBe(256 * 1024);
    expect(() => parseOscQueryTree({ CONTENTS: { avatar: { CONTENTS: { parameters: { CONTENTS: Object.fromEntries(
      Array.from({ length: 2000 }, (_, index) => [`FaceTracking/v2/Param${index}`, { TYPE: 'f', VALUE: [0] }])) } } } } }))
      .not.toThrow();
  });

  it('sanitizes RANGE entries to plain bounded MIN, MAX and VALS', () => {
    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let level = 0; level < 1000; level++) cursor = (cursor.next = {}) as Record<string, unknown>;
    const snapshot = parseOscQueryTree({ CONTENTS: { a: { FULL_PATH: '/avatar/parameters/R', TYPE: 'ff', VALUE: [0, 0], RANGE: [
      { MIN: 0, MAX: 1, VALS: [0, 'a', true, { x: 1 }], nested: deep, toJSON: 'x' },
      { MIN: '0', MAX: Infinity },
      [1, 2],
      null,
      'text',
    ] } } });
    expect(snapshot.parameters.get('R')?.range).toEqual([{ MIN: 0, MAX: 1, VALS: [0, 'a', true, null] }, {}, null, null, null]);
    expect(() => JSON.stringify(snapshot.parameters.get('R'))).not.toThrow();
    expect(() => parseOscQueryTree({ CONTENTS: { a: { FULL_PATH: '/dolly/Zoom', TYPE: 'f', VALUE: [0],
      RANGE: [{ VALS: Array(maxValueArrayLength + 1).fill(0) }] } } })).toThrow(/RANGE VALS exceeded 64/);
  });
});
