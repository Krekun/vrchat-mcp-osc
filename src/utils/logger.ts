import { open, rename, rm, type FileHandle } from 'node:fs/promises';

const levels = { error: 0, warn: 1, info: 2, debug: 3 };
export type LogLevel = keyof typeof levels;
const maxFileSize = 5 * 1024 * 1024;
type LogFields = Record<string, unknown>;

export function redactMessagePreview(text: string): string {
  return `[redacted ${Array.from(text).length} characters]`;
}

function sanitize(fields: LogFields): LogFields {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => {
    const sensitive = /authorization|bearer|token|secret|password|credential|cookie|chat|message|body|args|argv/i.test(key);
    const safeScalar = typeof value === 'boolean' || typeof value === 'number' || value === null;
    return [key, !sensitive && safeScalar ? value : '[redacted]'];
  }));
}

class Logger {
  private level: LogLevel = 'info';
  private filePath?: string;
  private file?: FileHandle;
  private fileSize = 0;
  private pending = Promise.resolve();
  private secret?: string;

  configure({ logLevel, logFile, httpToken }: { logLevel: LogLevel; logFile?: string; httpToken?: string }): void {
    this.level = logLevel;
    this.secret = httpToken;
    if (logFile !== this.filePath) {
      void this.close();
      this.filePath = logFile;
    }
  }

  error(message: string, fields?: LogFields): void { this.write('error', message, fields); }
  warn(message: string, fields?: LogFields): void { this.write('warn', message, fields); }
  info(message: string, fields?: LogFields): void { this.write('info', message, fields); }
  debug(message: string, fields?: LogFields): void { this.write('debug', message, fields); }

  // Callers use a fixed event message. Runtime data belongs in the sanitized fields.
  private write(level: LogLevel, message: string, fields: LogFields = {}): void {
    if (levels[level] > levels[this.level]) return;
    let safeMessage = message.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]');
    if (this.secret) safeMessage = safeMessage.replaceAll(this.secret, '[redacted]');
    const line = JSON.stringify({ time: new Date().toISOString(), level, message: safeMessage, ...sanitize(fields) }) + '\n';
    process.stderr.write(line);
    const path = this.filePath;
    if (path) this.pending = this.pending.then(() => this.append(path, line)).catch(() => {
      process.stderr.write('{"level":"warn","message":"Could not append to the log file"}\n');
    });
  }

  private async append(path: string, line: string): Promise<void> {
    const bytes = Buffer.byteLength(line);
    if (!this.file) {
      this.file = await open(path, 'a');
      this.fileSize = (await this.file.stat()).size;
    }
    if (this.fileSize > 0 && this.fileSize + bytes > maxFileSize) {
      await this.file.close();
      this.file = undefined;
      await rm(`${path}.1`, { force: true });
      await rename(path, `${path}.1`);
      this.file = await open(path, 'a');
      this.fileSize = 0;
    }
    await this.file.appendFile(line, 'utf8');
    this.fileSize += bytes;
  }

  close(): Promise<void> {
    this.filePath = undefined;
    this.pending = this.pending.then(async () => {
      const file = this.file;
      this.file = undefined;
      if (file) await file.close();
    }).catch(() => {
      process.stderr.write('{"level":"warn","message":"Could not close the log file"}\n');
    });
    return this.pending;
  }
}

export const logger = new Logger();
