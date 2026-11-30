import { open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { logger, redactMessagePreview, type LogLevel } from '../../src/utils/logger.js';
import { tempDirectory, testConfig } from '../helpers/fixtures.js';

vi.mock(import('node:fs/promises'), async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, open: vi.fn(fs.open) };
});

const nearLimit = 5 * 1024 * 1024 - 10;
let stderr = '';
let restoreStderr: () => void;

beforeEach(() => {
  stderr = '';
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
    stderr += String(chunk);
    return true;
  });
  restoreStderr = () => spy.mockRestore();
});

afterEach(async () => {
  try {
    await logger.close();
    logger.configure(testConfig());
  } finally {
    restoreStderr();
    vi.mocked(open).mockReset();
  }
});

function logEntries() {
  return stderr.trimEnd().split('\n').map(line => JSON.parse(line));
}

it.each([
  { name: 'rotates the file when the next entry exceeds 5 MiB', prefix: 'original log', backup: undefined },
  { name: 'replaces the .1 backup on the next rotation', prefix: 'new rotation source', backup: 'obsolete backup' },
])('$name', async ({ prefix, backup }) => {
  const logFile = join(await tempDirectory(), 'server.log');
  const original = Buffer.alloc(nearLimit, 'x');
  original.write(prefix);
  await writeFile(logFile, original);
  if (backup !== undefined) await writeFile(logFile + '.1', backup);

  logger.configure({ logLevel: 'info', logFile });
  logger.info('Log entry after rotation');
  await logger.close();

  const rotated = await readFile(logFile + '.1');
  expect(rotated.byteLength).toBe(nearLimit);
  expect(rotated.equals(original)).toBe(true);
  const contents = await readFile(logFile, 'utf8');
  expect(contents).toBe(stderr);
  expect(contents.split('\n')).toHaveLength(2);
  expect(JSON.parse(contents)).toEqual({
    time: expect.any(String), level: 'info', message: 'Log entry after rotation',
  });
});

it.each([
  { name: 'warns when the log file is a directory', rejectOpen: false },
  { name: 'warns when opening the directory fails with EISDIR', rejectOpen: true },
])('$name', async ({ rejectOpen }) => {
  const logFile = await tempDirectory();
  // Some Windows versions report EISDIR on write, so exercise an open rejection separately.
  if (rejectOpen) vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error('Is a directory'), { code: 'EISDIR' }));
  logger.configure({ logLevel: 'info', logFile });
  logger.info('Log entry for directory');
  await expect(logger.close()).resolves.toBeUndefined();

  expect(open).toHaveBeenCalledWith(logFile, 'a');
  expect(logEntries()).toEqual([
    { time: expect.any(String), level: 'info', message: 'Log entry for directory' },
    { level: 'warn', message: 'Could not append to the log file' },
  ]);
});

it('closes the old file handle when switching log files and supports repeated close calls', async () => {
  const directory = await tempDirectory();
  const firstFile = join(directory, 'first.log');
  const secondFile = join(directory, 'second.log');
  logger.configure({ logLevel: 'info', logFile: firstFile });
  logger.info('First file entry');
  const openFile = vi.mocked(open);
  await vi.waitFor(() => expect(openFile).toHaveBeenCalledWith(firstFile, 'a'));
  const [firstOpen] = openFile.mock.results;
  if (firstOpen?.type !== 'return') throw new Error('Expected the first log file to open.');
  const firstHandle = await firstOpen.value;
  expect(firstHandle.fd).toBeGreaterThanOrEqual(0);

  logger.configure({ logLevel: 'info', logFile: secondFile });
  logger.info('Second file entry');
  await vi.waitFor(() => expect(openFile).toHaveBeenLastCalledWith(secondFile, 'a'));
  expect(firstHandle.fd).toBe(-1);
  const closing = logger.close();
  await expect(logger.close()).resolves.toBeUndefined();
  await expect(closing).resolves.toBeUndefined();
  await expect(logger.close()).resolves.toBeUndefined();

  const [firstLine, secondLine] = stderr.trimEnd().split('\n');
  expect(logEntries()).toEqual([
    { time: expect.any(String), level: 'info', message: 'First file entry' },
    { time: expect.any(String), level: 'info', message: 'Second file entry' },
  ]);
  expect(await readFile(firstFile, 'utf8')).toBe(firstLine + '\n');
  expect(await readFile(secondFile, 'utf8')).toBe(secondLine + '\n');
});

it.each<[LogLevel, LogLevel[]]>([
  ['error', ['error']],
  ['warn', ['error', 'warn']],
  ['info', ['error', 'warn', 'info']],
  ['debug', ['error', 'warn', 'info', 'debug']],
])('filters entries at the %s log level', (logLevel, expected) => {
  logger.configure({ logLevel });
  logger.error('Error entry');
  logger.warn('Warn entry');
  logger.info('Info entry');
  logger.debug('Debug entry');

  expect(logEntries().map(entry => entry.level)).toEqual(expected);
});

it('redacts message previews using their Unicode code point count', () => {
  expect(redactMessagePreview('')).toBe('[redacted 0 characters]');
  expect(redactMessagePreview('A😀漢')).toBe('[redacted 3 characters]');
});

it('redacts Bearer credentials, the configured HTTP token and sensitive fields', () => {
  const httpToken = 'configured-http-token';
  const sensitiveFields = {
    authorization: 'authorization-value', bearer: 'bearer-value', tokenAge: 12345,
    secret: 'secret-value', password: 'password-value', credential: 'credential-value', cookie: 'cookie-value',
    chat: 'chat-value', messagePreview: 'preview-value', body: 'body-value', args: ['argument-value'], argv: ['argv-value'],
  };
  logger.configure({ logLevel: 'info', httpToken });
  logger.info(`bEaReR raw-credential, Bearer second-credential; ${httpToken} / ${httpToken}`, {
    ...sensitiveFields, count: 2, enabled: true, result: null, label: 'unsafe-text', details: { value: 'unsafe-object' },
  });

  expect(logEntries()).toEqual([{
    time: expect.any(String),
    level: 'info',
    message: 'Bearer [redacted], Bearer [redacted]; [redacted] / [redacted]',
    ...Object.fromEntries(Object.keys(sensitiveFields).map(key => [key, '[redacted]'])),
    count: 2,
    enabled: true,
    result: null,
    label: '[redacted]',
    details: '[redacted]',
  }]);
});
