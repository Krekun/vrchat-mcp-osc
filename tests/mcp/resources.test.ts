import { INVALID_PARAMS, ResourceNotFoundError } from '@modelcontextprotocol/client';
import { expect, it } from 'vitest';
import { connectInMemory, createRuntime, readJson, tempDirectory, writeAvatar } from '../helpers/fixtures.js';

it('lists and reads six JSON resources and two templates with resource-not-found errors', async () => {
  const root = await tempDirectory();
  const parameter = {
    name: 'FT/v2/EyeLeft', input: { address: '/avatar/parameters/FT/v2/EyeLeft', type: 'Float' },
  };
  await writeAvatar(root, 'usr_current', 'avtr_current', 'Local avatar', { parameters: [parameter] });
  const runtime = createRuntime('--no-mcp-app', '--osc-config-dir', root);
  const { state } = runtime;
  state.receive({ address: '/avatar/change', args: [{ type: 's', value: 'avtr_current' }] });
  await state.refreshAvatar();
  state.receive({ address: parameter.input.address, args: [{ type: 'f', value: 0.5 }] });
  state.receive({ address: '/usercamera/Mode', args: [{ type: 'i', value: 2 }] });
  state.receive({ address: '/tracking/vrsystem/head/pose', args: [1, 1.5, 0, 0, 90, 0].map(value => ({ type: 'f' as const, value })) });
  const client = await connectInMemory(runtime);

  const { resources } = await client.listResources();
  expect(resources.map(item => item.uri).sort()).toEqual([
    'vrchat://avatar/current', 'vrchat://avatar/parameters', 'vrchat://camera/state', 'vrchat://osc/recent', 'vrchat://status',
    'vrchat://tracking/vrsystem',
  ]);
  const { resourceTemplates } = await client.listResourceTemplates();
  expect(resourceTemplates.map(item => item.uriTemplate).sort()).toEqual([
    'vrchat://avatar/parameters/{name}', 'vrchat://avatars/{avatarId}',
  ]);
  expect([...resources, ...resourceTemplates].map(item => item.mimeType)).toEqual(Array(8).fill('application/json'));

  expect(await readJson(client, 'vrchat://status')).toMatchObject({ activeUserId: 'usr_current', oscqueryConnected: false });
  expect(await readJson(client, 'vrchat://avatar/current')).toMatchObject({
    id: 'avtr_current', name: 'Local avatar', fullFaceTracking: null, parameterCount: 1,
  });
  const expectedParameter = { name: parameter.name, address: parameter.input.address, type: 'Float', value: 0.5, writable: true, range: null };
  expect(await readJson(client, 'vrchat://avatar/parameters')).toEqual([expectedParameter]);
  expect(await readJson(client, 'vrchat://avatar/parameters/FT%2Fv2%2FEyeLeft')).toEqual(expectedParameter);
  expect(await readJson(client, 'vrchat://camera/state')).toEqual({ '/usercamera/Mode': 2 });
  expect(await readJson(client, 'vrchat://tracking/vrsystem')).toEqual({ '/tracking/vrsystem/head/pose': [1, 1.5, 0, 0, 90, 0] });
  expect(await readJson(client, 'vrchat://osc/recent')).toEqual([
    { address: '/avatar/change', value: 'avtr_current', receivedAt: expect.any(String) },
    { address: parameter.input.address, value: 0.5, receivedAt: expect.any(String) },
    { address: '/usercamera/Mode', value: 2, receivedAt: expect.any(String) },
    { address: '/tracking/vrsystem/head/pose', value: [1, 1.5, 0, 0, 90, 0], receivedAt: expect.any(String) },
  ]);
  expect(await readJson(client, 'vrchat://avatars/avtr_current')).toEqual({
    id: 'avtr_current', name: 'Local avatar', parameters: [parameter],
  });

  for (const uri of ['vrchat://avatars/avtr_absent', 'vrchat://avatar/parameters/Missing', 'vrchat://missing']) {
    const missing = client.readResource({ uri });
    await expect(missing).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(missing).rejects.toMatchObject({ code: INVALID_PARAMS, uri });
  }
});
