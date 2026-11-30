import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { expect, onTestFinished } from 'vitest';
import { parseCliArgs } from '../../src/config/cli.js';
import { VrchatMcpServer } from '../../src/mcp/server.js';
import { startFakeVrchat, type avatarTree } from './fake-vrchat.js';

export function testConfig(...args: string[]) {
  return parseCliArgs(['--no-oscquery', '--osc-receive-port', '0', '--http-port', '0', ...args], {});
}

export function createRuntime(...args: string[]) {
  const runtime = new VrchatMcpServer(testConfig(...args));
  onTestFinished(() => runtime.shutdown());
  return runtime;
}

export async function connectInMemory(runtime: VrchatMcpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'vrchat-mcp-tests', version: '1.0.0' });
  const server = runtime.createMcpServer();
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport, { timeout: 3000 });
  return client;
}

export async function fakeVrchat(tree?: ReturnType<typeof avatarTree>) {
  const fake = await startFakeVrchat(tree);
  onTestFinished(async () => {
    await fake.close();
    expect(fake.errors).toEqual([]);
  });
  return fake;
}

export async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args }, { timeout: 3000 });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  const structured = result.structuredContent;
  expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(structured) }]);
  return structured;
}

export async function readJson(client: Client, uri: string): Promise<unknown> {
  const { contents } = await client.readResource({ uri });
  expect(contents).toHaveLength(1);
  const [content] = contents;
  if (!content || !('text' in content)) throw new Error('Expected a text resource for ' + uri);
  expect(content).toMatchObject({ uri, mimeType: 'application/json' });
  return JSON.parse(content.text);
}

export async function tempDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'vrchat-mcp-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

export async function writeAvatar(root: string, user: string, id: string, name: string, options: {
  mtime?: Date; bom?: boolean; parameters?: unknown[];
} = {}) {
  const directory = join(root, user, 'Avatars');
  await mkdir(directory, { recursive: true });
  const path = join(directory, id + '.json');
  await writeFile(path, (options.bom ? '\uFEFF' : '') + JSON.stringify({ id, name, parameters: options.parameters ?? [] }));
  if (options.mtime) await utimes(path, options.mtime, options.mtime);
  return path;
}
