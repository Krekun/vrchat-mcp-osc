import { describe, expect, it } from 'vitest';
import { decodeOscPacket, encodeOscMessage, type OscTypedArg } from '../../src/osc/codec.js';

const hex = (value: string) => Buffer.from(value.replace(/\s/g, ''), 'hex');

function bundle(...packets: Buffer[]) {
  return Buffer.concat([hex('2362756e646c6500 0000000000000001'), ...packets.flatMap(packet => {
    const size = Buffer.alloc(4);
    size.writeInt32BE(packet.length);
    return [size, packet];
  })]);
}

describe('OSC 1.0 wire format', () => {
  it('encodes explicit tags, big-endian numbers, UTF-8, blobs and zero-byte booleans', () => {
    const args: OscTypedArg[] = [
      { type: 'i', value: -2 }, { type: 'f', value: 1 }, { type: 's', value: '日本🙂' },
      { type: 'T' }, { type: 'F' }, { type: 'b', value: hex('010203') },
    ];
    const wire = hex('2f616263 00000000 2c696673 54466200 fffffffe 3f800000 e697a5e6 9cacf09f 99820000 00000003 01020300');
    expect(encodeOscMessage('/abc', args)).toEqual(wire);
    expect(decodeOscPacket(wire)).toEqual([{ address: '/abc', args }]);
  });

  it('adds a full padding word to four-byte strings and handles empty strings and blobs', () => {
    const wire = hex('2f780000 2c737362 00000000 61626364 00000000 00000000 00000000');
    const args: OscTypedArg[] = [{ type: 's', value: 'abcd' }, { type: 's', value: '' }, { type: 'b', value: Buffer.alloc(0) }];
    expect(encodeOscMessage('/x', args)).toEqual(wire);
    expect(decodeOscPacket(wire)).toEqual([{ address: '/x', args }]);
  });

  it('flattens nested bundles in wire order', () => {
    const first = encodeOscMessage('/first', []);
    const second = encodeOscMessage('/second', [{ type: 'i', value: 1 }]);
    const third = encodeOscMessage('/third', [{ type: 'F' }]);
    expect(decodeOscPacket(bundle(first, bundle(second, bundle(), third)))).toEqual([
      { address: '/first', args: [] }, { address: '/second', args: [{ type: 'i', value: 1 }] },
      { address: '/third', args: [{ type: 'F' }] },
    ]);
  });

  it.each([
    ['empty', ''], ['unaligned', '2f7800'], ['unterminated', '2f616263'],
    ['nonzero padding', '2f780001 2c000000'], ['invalid UTF-8', '2fff0000 2c000000'],
    ['unknown tag', '2f780000 2c680000'], ['truncated int', '2f780000 2c690000'],
    ['negative blob size', '2f780000 2c620000 ffffffff'],
    ['truncated blob padding', '2f780000 2c620000 00000003'],
    ['trailing bytes', '2f780000 2c000000 00000000'],
    ['truncated bundle element', '2362756e646c6500 0000000000000001 00000008 2f780000'],
    ['zero-sized bundle element', '2362756e646c6500 0000000000000001 00000000'],
  ])('rejects %s packets', (_label, data) => {
    expect(() => decodeOscPacket(hex(data))).toThrow();
  });

  it('rejects excessive bundle nesting and invalid outbound data', () => {
    let packet = encodeOscMessage('/x', []);
    for (let level = 0; level < 33; level++) packet = bundle(packet);
    expect(() => decodeOscPacket(packet)).toThrow(/depth/);
    expect(() => encodeOscMessage('x', [])).toThrow(/address/);
    expect(() => encodeOscMessage('/x', [{ type: 's', value: 'a\0b' }])).toThrow(/NUL/);
    expect(() => encodeOscMessage('/x', [{ type: 'i', value: 1.5 }])).toThrow(/integer/);
    expect(() => encodeOscMessage('/x', [{ type: 'i', value: 2 ** 31 }])).toThrow(RangeError);
  });
});
