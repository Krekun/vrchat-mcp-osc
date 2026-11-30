import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getOscConfigDirs, loadLocalConfig } from '../../src/osc/local-config.js';
import { createRuntime, tempDirectory, testConfig, writeAvatar } from '../helpers/fixtures.js';

describe('local avatar configuration', () => {
  it('selects by newest avatar mtime, a unique active avatar match or explicit user', async () => {
    const root = await tempDirectory();
    const old = new Date('2025-01-01T00:00:00Z');
    const recent = new Date('2025-03-01T00:00:00Z');
    await writeAvatar(root, 'usr_old', 'avtr_old', 'Old avatar', { mtime: old });
    await writeAvatar(root, 'usr_new', 'avtr_new', 'New avatar', { mtime: recent });
    await writeAvatar(root, 'usr_new', 'avtr_shared', 'New profile copy', { mtime: recent });
    await writeAvatar(root, 'usr_old', 'avtr_shared', 'Old profile copy', { mtime: old });
    await writeAvatar(root, 'unrelated', 'avtr_other', 'Invalid profile name');

    const config = testConfig('--osc-config-dir', root);
    const latest = await loadLocalConfig(config);
    expect(latest.activeUserId).toBe('usr_new');
    expect([...latest.avatars.keys()]).toEqual(['avtr_new', 'avtr_shared']);
    expect((await loadLocalConfig(config, 'avtr_shared')).avatars.get('avtr_shared')?.name).toBe('New profile copy');
    const matching = await loadLocalConfig(config, 'avtr_old');
    expect(matching.activeUserId).toBe('usr_old');
    expect([...matching.avatars.keys()]).toEqual(['avtr_old', 'avtr_shared']);

    expect(await loadLocalConfig(testConfig('--osc-config-dir', root, '--vrc-user-id', 'usr_new'), 'avtr_old')).toEqual(latest);
    expect(await loadLocalConfig(testConfig('--osc-config-dir', root, '--no-local-config'), 'avtr_old'))
      .toEqual({ activeUserId: null, avatars: new Map() });
    expect((await loadLocalConfig({ ...config, vrcUserId: 'usr_missing' })).activeUserId).toBeNull();
    await expect(loadLocalConfig({ ...config, vrcUserId: 'usr_old/../usr_new' })).rejects.toThrow(/user ID/);
  });

  it('includes the Windows and Steam Proton path layouts', () => {
    const home = join('fake', 'home');
    const windows = ['AppData', 'LocalLow', 'VRChat', 'VRChat', 'OSC'];
    expect(getOscConfigDirs(home)).toEqual([
      join(home, ...windows),
      join(home, '.local', 'share', 'Steam', 'steamapps', 'compatdata', '438100', 'pfx', 'drive_c', 'users', 'steamuser', ...windows),
    ]);
  });

  it('reads BOM-prefixed files, sanitizes names and drops deleted or malformed files on reload', async () => {
    const root = await tempDirectory();
    const parameter = { name: 'FT\u0001/v2\n/EyeLeft', input: { address: '/avatar/parameters/FT/v2/EyeLeft', type: 'Float' } };
    const file = await writeAvatar(root, 'usr_test', 'avtr_test', '名\u0000前\n🙂', { bom: true, parameters: [parameter] });
    const invalid = await writeAvatar(root, 'usr_test', 'avtr_invalid', 'Invalid');
    await writeFile(invalid, '{');
    const mismatched = await writeAvatar(root, 'usr_test', 'avtr_mismatch', 'Mismatch');
    await writeFile(mismatched, JSON.stringify({ id: 'avtr_unrelated', name: 'Mismatch', parameters: [] }));

    const { state } = createRuntime('--osc-config-dir', root);
    await state.reloadLocalAvatars();
    expect(state.listLocalAvatars()).toEqual([{
      id: 'avtr_test', name: '名前🙂', parameters: [{ ...parameter, name: 'FT/v2/EyeLeft' }],
    }]);
    await unlink(file);
    await state.reloadLocalAvatars();
    expect(state.getLocalAvatar('avtr_test')).toBeUndefined();
    expect(state.listLocalAvatars()).toEqual([]);
  });
});
