import { describe, expect, it } from 'vitest';
import { ChatboxLimiter, ChatboxRateLimitError, prepareChatboxMessage } from '../../src/state/chatbox-limiter.js';

describe('chatbox limits', () => {
  it('accepts at most 144 code points and nine normalized lines', () => {
    const text = '🙂'.repeat(144);
    expect(prepareChatboxMessage(text)).toEqual({ text, characters: 144, lines: 1, truncated: false });
    expect(() => prepareChatboxMessage(text + 'a')).toThrow(/144 characters/);
    const nine = Array(9).fill('a').join('\r\n');
    expect(prepareChatboxMessage(nine)).toEqual({ text: nine.replace(/\r/g, ''), characters: 17, lines: 9, truncated: false });
    expect(() => prepareChatboxMessage(nine + '\rX')).toThrow(/9 lines/);
    expect(() => prepareChatboxMessage('a\0b', true)).toThrow(/NUL/);
  });

  it('cuts at the first limit without splitting emoji or adding a tenth line', () => {
    const text = 'a'.repeat(143) + '🙂';
    expect(prepareChatboxMessage(text + '🙂', true)).toEqual({ text, characters: 144, lines: 1, truncated: true });
    const lines = Array(9).fill('日').join('\n');
    expect(prepareChatboxMessage(lines + '\n終', true)).toEqual({ text: lines, characters: 17, lines: 9, truncated: true });
  });

  it('permits five immediate sends and refills one slot per second up to five', () => {
    let now = 10_000;
    const limiter = new ChatboxLimiter(() => now);
    for (let i = 0; i < 5; i++) limiter.consume();
    expect(() => limiter.consume()).toThrow(ChatboxRateLimitError);
    now += 450;
    expect(() => limiter.consume()).toThrow('Retry in 0.550 seconds.');
    now -= 100;
    expect(() => limiter.consume()).toThrow('Retry in 0.550 seconds.');
    now = 11_000;
    limiter.consume();
    expect(() => limiter.consume()).toThrow('Retry in 1.000 seconds.');
    now += 60_000;
    for (let i = 0; i < 5; i++) limiter.consume();
    expect(() => limiter.consume()).toThrow('Retry in 1.000 seconds.');
  });
});
