const maxCharacters = 144;
const maxLines = 9;

export function prepareChatboxMessage(message: string, truncate = false) {
  const text = message.replace(/\r\n?/g, '\n');
  if (text.includes('\0')) throw new Error('Chatbox messages cannot contain NUL.');
  let characters = 0;
  let lines = 1;
  let end = 0;
  for (const character of text) {
    if (characters === maxCharacters || (character === '\n' && lines === maxLines)) {
      if (!truncate) throw new Error(`Chatbox messages may contain at most ${maxCharacters} characters and ${maxLines} lines.`);
      break;
    }
    characters++;
    if (character === '\n') lines++;
    end += character.length;
  }
  return { text: text.slice(0, end), characters, lines, truncated: end < text.length };
}

export class ChatboxRateLimitError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`Chatbox rate limit exceeded. Retry in ${retryAfterSeconds.toFixed(3)} seconds.`);
  }
}

export class ChatboxLimiter {
  private available = 5;
  private lastRefill: number;

  constructor(private readonly now: () => number = () => performance.now()) {
    this.lastRefill = now();
  }

  consume(): void {
    const time = Math.max(this.lastRefill, this.now());
    this.available = Math.min(5, this.available + ((time - this.lastRefill) / 1000));
    this.lastRefill = time;
    if (this.available < 1) throw new ChatboxRateLimitError(Math.ceil((1 - this.available) * 1000) / 1000);
    this.available--;
  }
}
