import { describe, expect, it } from 'vitest';

const chatboxTabModulePath = '../../ui/src/components/ChatboxTab.js';
const { buildChatboxSendArgs, initialChatboxDeliveryMode } = await import(chatboxTabModulePath) as {
  initialChatboxDeliveryMode: (draftByDefault?: boolean) => 'draft' | 'send';
  buildChatboxSendArgs: (params: {
    message: string;
    mode: 'draft' | 'send';
    modeTouched: boolean;
    draftByDefault?: boolean;
    notification: boolean;
    truncate: boolean;
  }) => {
    message: string;
    send_immediately?: boolean;
    notification: boolean;
    truncate: boolean;
  };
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

describe('buildChatboxSendArgs', () => {
  it('omits send_immediately when draftByDefault is undefined and mode was not touched', () => {
    const args = buildChatboxSendArgs({
      message: 'hello',
      mode: 'send',
      modeTouched: false,
      draftByDefault: undefined,
      notification: true,
      truncate: false,
    });
    expect(args).toEqual({ message: 'hello', notification: true, truncate: false });
    expect('send_immediately' in args).toBe(false);
  });

  it('includes send_immediately when draftByDefault is resolved to true or false', () => {
    expect(buildChatboxSendArgs({
      message: 'hello',
      mode: 'draft',
      modeTouched: false,
      draftByDefault: true,
      notification: true,
      truncate: false,
    })).toEqual({ message: 'hello', send_immediately: false, notification: true, truncate: false });

    expect(buildChatboxSendArgs({
      message: 'hello',
      mode: 'send',
      modeTouched: false,
      draftByDefault: false,
      notification: false,
      truncate: true,
    })).toEqual({ message: 'hello', send_immediately: true, notification: false, truncate: true });
  });

  it('includes send_immediately when user manually toggled mode even if draftByDefault is undefined', () => {
    expect(buildChatboxSendArgs({
      message: 'hello',
      mode: 'draft',
      modeTouched: true,
      draftByDefault: undefined,
      notification: true,
      truncate: false,
    })).toEqual({ message: 'hello', send_immediately: false, notification: true, truncate: false });

    expect(buildChatboxSendArgs({
      message: 'hello',
      mode: 'send',
      modeTouched: true,
      draftByDefault: undefined,
      notification: true,
      truncate: false,
    })).toEqual({ message: 'hello', send_immediately: true, notification: true, truncate: false });
  });
});
