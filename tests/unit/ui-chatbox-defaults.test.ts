import { describe, expect, it } from 'vitest';

const chatboxTabModulePath = '../../ui/src/components/ChatboxTab.js';
const { initialChatboxDeliveryMode } = await import(chatboxTabModulePath) as {
  initialChatboxDeliveryMode: (draftByDefault: boolean) => 'draft' | 'send';
};

describe('initialChatboxDeliveryMode', () => {
  it('returns draft when draftByDefault is true', () => {
    expect(initialChatboxDeliveryMode(true)).toBe('draft');
  });

  it('returns send when draftByDefault is false', () => {
    expect(initialChatboxDeliveryMode(false)).toBe('send');
  });
});
