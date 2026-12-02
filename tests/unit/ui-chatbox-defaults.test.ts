import { describe, expect, it } from 'vitest';

const chatboxTabModulePath = '../../ui/src/components/ChatboxTab.js';
const { chatboxSendImmediately, initialChatboxDeliveryMode } = await import(chatboxTabModulePath) as {
  initialChatboxDeliveryMode: (draftByDefault?: boolean) => 'draft' | 'send';
  chatboxSendImmediately: (
    mode: 'draft' | 'send',
    draftByDefault: boolean | undefined,
    modeTouched: boolean,
  ) => boolean | undefined;
};

describe('initialChatboxDeliveryMode', () => {
  it('returns draft when draftByDefault is true', () => {
    expect(initialChatboxDeliveryMode(true)).toBe('draft');
  });

  it('returns send when draftByDefault is false or undefined', () => {
    expect(initialChatboxDeliveryMode(false)).toBe('send');
    expect(initialChatboxDeliveryMode(undefined)).toBe('send');
  });
});

describe('chatboxSendImmediately', () => {
  it('omits send_immediately when draftByDefault is unresolved and mode was not touched', () => {
    expect(chatboxSendImmediately('send', undefined, false)).toBeUndefined();
    expect(chatboxSendImmediately('draft', undefined, false)).toBeUndefined();
  });

  it('respects explicit user selection even before draftByDefault arrives', () => {
    expect(chatboxSendImmediately('draft', undefined, true)).toBe(false);
    expect(chatboxSendImmediately('send', undefined, true)).toBe(true);
  });

  it('passes explicit boolean once draftByDefault is resolved', () => {
    expect(chatboxSendImmediately('draft', true, false)).toBe(false);
    expect(chatboxSendImmediately('send', false, false)).toBe(true);
    expect(chatboxSendImmediately('send', true, true)).toBe(true);
    expect(chatboxSendImmediately('draft', false, true)).toBe(false);
  });
});
