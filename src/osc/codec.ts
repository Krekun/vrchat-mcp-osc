import { TextDecoder } from 'node:util';

export type OscTypedArg =
  | { type: 'i'; value: number }
  | { type: 'f'; value: number }
  | { type: 's'; value: string }
  | { type: 'b'; value: Buffer }
  | { type: 'T' }
  | { type: 'F' };

export interface OscMessage {
  address: string;
  args: OscTypedArg[];
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const paddedLength = (length: number) => Math.ceil(length / 4) * 4;

function oscString(text: string): Buffer {
  if (text.includes('\0')) throw new Error('OSC strings cannot contain NUL.');
  const bytes = Buffer.from(text, 'utf8');
  const padded = Buffer.alloc(paddedLength(bytes.length + 1));
  bytes.copy(padded);
  return padded;
}

export function encodeOscMessage(address: string, args: readonly OscTypedArg[]): Buffer {
  if (!address.startsWith('/')) throw new Error('An OSC address must start with /.');
  const chunks = [oscString(address), oscString(',' + args.map(arg => arg.type).join(''))];
  for (const arg of args) {
    switch (arg.type) {
      case 'i': {
        if (!Number.isInteger(arg.value)) throw new Error('OSC int32 requires an integer.');
        const bytes = Buffer.alloc(4);
        bytes.writeInt32BE(arg.value);
        chunks.push(bytes);
        break;
      }
      case 'f': {
        const bytes = Buffer.alloc(4);
        bytes.writeFloatBE(arg.value);
        chunks.push(bytes);
        break;
      }
      case 's': chunks.push(oscString(arg.value)); break;
      case 'b': {
        const bytes = Buffer.alloc(4 + paddedLength(arg.value.length));
        bytes.writeInt32BE(arg.value.length);
        arg.value.copy(bytes, 4);
        chunks.push(bytes);
        break;
      }
      case 'T': case 'F': break;
    }
  }
  return Buffer.concat(chunks);
}

class PacketReader {
  offset = 0;
  constructor(readonly buffer: Buffer) {}

  get remaining(): number { return this.buffer.length - this.offset; }

  take(length: number): Buffer {
    if (length < 0 || length > this.remaining) throw new Error('Truncated OSC packet.');
    const bytes = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return bytes;
  }

  padding(length: number): void {
    if (this.take(length).some(byte => byte !== 0)) throw new Error('Invalid OSC padding.');
  }

  string(): string {
    const end = this.buffer.indexOf(0, this.offset);
    if (end < 0) throw new Error('Unterminated OSC string.');
    const length = end - this.offset;
    const text = decoder.decode(this.take(length));
    this.padding(paddedLength(length + 1) - length);
    return text;
  }
}

function decode(buffer: Buffer, messages: OscMessage[], depth: number): void {
  if (depth > 32 || buffer.length === 0 || buffer.length % 4 !== 0) throw new Error('Invalid OSC packet size or bundle depth.');
  const reader = new PacketReader(buffer);
  const address = reader.string();
  if (address === '#bundle') {
    reader.take(8); // Timetag. Incoming messages are applied in packet order.
    while (reader.remaining) {
      const size = reader.take(4).readInt32BE();
      decode(reader.take(size), messages, depth + 1);
    }
    return;
  }

  if (!address.startsWith('/')) throw new Error('Invalid OSC address.');
  const tags = reader.string();
  if (!tags.startsWith(',')) throw new Error('Invalid OSC type tag string.');
  const args: OscTypedArg[] = [];
  for (const type of tags.slice(1)) {
    switch (type) {
      case 'i': args.push({ type, value: reader.take(4).readInt32BE() }); break;
      case 'f': args.push({ type, value: reader.take(4).readFloatBE() }); break;
      case 's': args.push({ type, value: reader.string() }); break;
      case 'b': {
        const size = reader.take(4).readInt32BE();
        const value = Buffer.from(reader.take(size));
        reader.padding(paddedLength(size) - size);
        args.push({ type, value });
        break;
      }
      case 'T': case 'F': args.push({ type }); break;
      default: throw new Error('Unsupported OSC type tag.');
    }
  }
  if (reader.remaining) throw new Error('Unexpected trailing bytes in OSC packet.');
  messages.push({ address, args });
}

export function decodeOscPacket(buffer: Buffer): OscMessage[] {
  const messages: OscMessage[] = [];
  decode(buffer, messages, 0);
  return messages;
}
