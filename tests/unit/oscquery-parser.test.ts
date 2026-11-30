import { describe, expect, it } from 'vitest';
import { fetchOscQuerySnapshot, parseOscQueryTree } from '../../src/osc/oscquery.js';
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
