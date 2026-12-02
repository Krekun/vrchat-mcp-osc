import { lstat, open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { avatarIdSchema, userIdSchema, type CliConfig } from '../config/cli.js';
import { logger } from '../utils/logger.js';

export function sanitizeName(value: string, maxLength = 256): string {
  return Array.from(value.replace(/\p{Cc}/gu, '')).slice(0, maxLength).join('');
}

/** Avatar JSON files read per profile. */
export const maxAvatarFiles = 1000;
/** Parameters kept per avatar; later entries are ignored. */
export const maxParametersPerAvatar = 2048;
/** Largest avatar JSON file read, in bytes. */
export const maxAvatarFileBytes = 2 * 1024 * 1024;

// Local files may only describe avatar parameters, never redirect writes to /input/, /chatbox/, /dolly/ and so on.
const endpoint = z.object({
  address: z.string().regex(/^\/avatar\/parameters\/[^\s]+$/u).refine(value => !value.includes('\0')),
  type: z.string().min(1),
});
const avatarSchema = z.object({
  id: avatarIdSchema,
  name: z.string().transform(value => sanitizeName(value)),
  parameters: z.preprocess(value => Array.isArray(value) ? value.slice(0, maxParametersPerAvatar) : value, z.array(z.object({
    name: z.string().transform(value => sanitizeName(value)),
    input: endpoint.optional(),
    output: endpoint.optional(),
  }))),
});

export type LocalAvatar = z.output<typeof avatarSchema>;
type LocalOptions = Pick<CliConfig, 'noLocalConfig' | 'oscConfigDir' | 'vrcUserId'>;
export interface LocalConfigSnapshot {
  activeUserId: string | null;
  avatars: Map<string, LocalAvatar>;
}

export function getOscConfigDirs(home = homedir()): string[] {
  const windows = ['AppData', 'LocalLow', 'VRChat', 'VRChat', 'OSC'];
  return [join(home, ...windows), join(home, '.local', 'share', 'Steam', 'steamapps', 'compatdata',
    '438100', 'pfx', 'drive_c', 'users', 'steamuser', ...windows)];
}

const validUserId = (name: string) => userIdSchema.safeParse(name).success && basename(name) === name;
const validFile = (name: string) => name.endsWith('.json') && avatarIdSchema.safeParse(name.slice(0, -5)).success;

interface Profile {
  id: string;
  directory: string;
  files: string[];
  mtime: number;
}

async function inspectProfile(root: string, id: string, rank: boolean): Promise<Profile | undefined> {
  const profilePath = join(root, id);
  const directory = join(profilePath, 'Avatars');
  const profile = await lstat(profilePath).catch(() => undefined);
  if (!profile?.isDirectory()) return;
  const avatars = await lstat(directory).catch(() => undefined);
  if (!avatars?.isDirectory()) return { id, directory, files: [], mtime: profile.mtimeMs };
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const files = entries.filter(item => item.isFile() && validFile(item.name)).map(item => item.name).sort();
  const ranked = rank ? files.slice(0, maxAvatarFiles) : [];
  const fileTimes = await Promise.all(ranked.map(file => lstat(join(directory, file)).catch(() => undefined)));
  let latestFile: number | undefined;
  for (const file of fileTimes) {
    if (file?.isFile()) latestFile = latestFile === undefined ? file.mtimeMs : Math.max(latestFile, file.mtimeMs);
  }
  return { id, directory, files, mtime: latestFile ?? avatars.mtimeMs };
}

export async function loadLocalConfig(options: LocalOptions, avatarId?: string | null): Promise<LocalConfigSnapshot> {
  const avatars = new Map<string, LocalAvatar>();
  let activeUserId: string | null = null;
  if (options.noLocalConfig) return { activeUserId, avatars };
  if (options.vrcUserId !== undefined && !validUserId(options.vrcUserId)) throw new Error('Invalid VRChat user ID.');

  const roots = options.oscConfigDir ? [options.oscConfigDir] : getOscConfigDirs();
  const profiles: Profile[] = [];
  for (const root of roots) {
    if (options.vrcUserId) {
      const profile = await inspectProfile(root, options.vrcUserId, false);
      if (profile) profiles.push(profile);
    } else {
      const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || !validUserId(entry.name)) continue;
        const profile = await inspectProfile(root, entry.name, true);
        if (profile) profiles.push(profile);
      }
    }
  }

  const matching = avatarId ? profiles.filter(profile => profile.files.includes(`${avatarId}.json`)) : [];
  const latest = profiles.sort((a, b) => b.mtime - a.mtime || a.id.localeCompare(b.id))[0];
  const selected = matching.length === 1 ? matching[0] : latest;
  if (!selected) return { activeUserId, avatars };
  activeUserId = selected.id;
  let files = selected.files;
  if (files.length > maxAvatarFiles) {
    logger.debug('Too many local OSC avatar configurations; ignoring the rest', { limit: maxAvatarFiles });
    // Keep the active avatar so it is never skipped by the per-profile file limit.
    const activeFile = avatarId ? `${avatarId}.json` : undefined;
    files = files.slice(0, maxAvatarFiles);
    if (activeFile && !files.includes(activeFile) && selected.files.includes(activeFile)) {
      files = [...files.slice(0, maxAvatarFiles - 1), activeFile];
    }
  }
  for (const file of files) {
    try {
      const text = await readAvatarFile(join(selected.directory, file));
      if (text === undefined) continue;
      const json: unknown = JSON.parse(text.replace(/^\uFEFF/u, ''));
      const avatar = avatarSchema.safeParse(json);
      if (avatar.success && `${avatar.data.id}.json` === file) avatars.set(avatar.data.id, avatar.data);
    } catch {
      logger.debug('Could not read a local OSC avatar configuration');
    }
  }
  return { activeUserId, avatars };
}

// Opens the file once and validates the opened handle, so a swapped-in symlink or huge file is never read.
async function readAvatarFile(path: string): Promise<string | undefined> {
  const link = await lstat(path, { bigint: true });
  if (!link.isFile() || link.isSymbolicLink()) return;
  const handle = await open(path, 'r');
  try {
    const stat = await handle.stat({ bigint: true });
    // The opened file must be the one inspected above. Windows reports dev 0 from lstat, so compare it only when known.
    if (!stat.isFile() || stat.ino !== link.ino || (link.dev && stat.dev && stat.dev !== link.dev)) return;
    if (stat.size > BigInt(maxAvatarFileBytes)) {
      logger.debug('Skipped an oversized local OSC avatar configuration', { bytes: Number(stat.size) });
      return;
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}
