import { useEffect, useState } from 'preact/hooks';
import type { PanelSnapshot, PanelState } from '../../../src/mcp/panel-state';
import type { RunTool } from '../App';
import { formatValue } from './format';
import { NumericControl } from './NumericControl';

const emotes = ['Clear', 'Wave', 'Clap', 'Point', 'Cheer', 'Dance', 'Backflip', 'Sadness', 'Die'];
type Parameter = PanelState['parameters'][number];

function bounds(range: Parameter['range'], type: 'Int' | 'Float') {
  const defaults = type === 'Int' ? [-2147483648, 2147483647] as const : [-1, 1] as const;
  const advertised = range?.[0];
  if (!advertised || typeof advertised !== 'object') return defaults;
  const min = 'MIN' in advertised && typeof advertised.MIN === 'number' ? advertised.MIN : defaults[0];
  const max = 'MAX' in advertised && typeof advertised.MAX === 'number' ? advertised.MAX : defaults[1];
  return min <= max ? [min, max] as const : defaults;
}

function ParameterRow({ parameter, generation, runTool }: { parameter: Parameter; generation: number; runTool: RunTool }) {
  const { name, address, value, type, writable, writableConfirmed, range } = parameter;
  const boolValue = value === true || value === 1;
  const [checked, setChecked] = useState(boolValue);
  const [pending, setPending] = useState(false);
  useEffect(() => setChecked(boolValue), [boolValue]);

  async function write(next: number | boolean, continuous = false) {
    return runTool('set_avatar_parameters', { parameters: [{ name, value: next }], expectedAvatarGeneration: generation },
      continuous ? { key: `avatar:${generation}:${name}` } : undefined);
  }

  async function toggle(next: boolean) {
    setPending(true);
    setChecked(next);
    if (!await write(next)) setChecked(boolValue);
    setPending(false);
  }

  const editable = writable && writableConfirmed;
  const numeric = type === 'Int' || type === 'Float';
  const [min, max] = numeric ? bounds(range, type) : [0, 0];
  return <li class="parameter">
    <div class="parameter-label">
      <strong title={address}>{name}</strong>
      <small>{type}{writable ? '' : ' · Read-only'}{writable && !writableConfirmed ? ' · Write access unconfirmed' : ''}</small>
    </div>
    {editable && type === 'Bool' ? <input type="checkbox" aria-label={name} checked={checked} disabled={pending}
      onChange={event => void toggle(event.currentTarget.checked)} /> :
      editable && numeric ? <NumericControl label={name} value={typeof value === 'number' ? value : undefined}
        slider={type === 'Float'} integer={type === 'Int'} min={min} max={max} step={type === 'Int' ? 1 : (max - min) / 200 || 0.01}
        onWrite={next => write(next, type === 'Float')} /> : <output>{formatValue(value)}</output>}
  </li>;
}

interface Props {
  state: PanelState | undefined;
  avatar: PanelSnapshot['avatar'] | undefined;
  search: string;
  writableOnly: boolean;
  offset: number;
  limit: number;
  loading: boolean;
  setSearch(value: string): void;
  setWritableOnly(value: boolean): void;
  setOffset(value: number): void;
  reloadLocal(): void;
  refresh(): void;
  runTool: RunTool;
}

export function AvatarTab(props: Props) {
  const { state, avatar, search, writableOnly, offset, limit, loading, setSearch, setWritableOnly, setOffset, reloadLocal, refresh, runTool } = props;
  const [selected, setSelected] = useState('');
  const [changing, setChanging] = useState(false);
  const local = state?.localAvatars?.find(item => item.id === selected);
  const total = state?.total ?? 0;
  async function switchAvatar() {
    if (!local) return;
    setChanging(true);
    if (await runTool('change_avatar', { avatarId: local.id })) {
      setOffset(0);
      refresh();
    }
    setChanging(false);
  }

  return <>
    <section class="group">
      <div class="section-heading">
        <h2>Local avatars</h2>
        <button type="button" disabled={loading || changing} onClick={reloadLocal}>{state?.localAvatars ? 'Reload local avatars' : 'Load local avatars'}</button>
      </div>
      {state?.localAvatars && (state.localAvatars.length ? <div class="row filters">
        <select aria-label="Local avatar" value={selected} disabled={changing} onChange={event => {
          setSelected(event.currentTarget.value);
        }}>
          <option value="">Select an avatar</option>
          {state.localAvatars.map(({ id, name, parameterCount }) => <option key={id} value={id}>{name} ({parameterCount})</option>)}
        </select>
        <button type="button" disabled={!local || changing} onClick={() => void switchAvatar()}>
          {changing ? 'Switching…' : 'Switch avatar'}
        </button>
      </div> : <p class="hint">No local avatars found.</p>)}
    </section>
    <section class="group">
      <div class="section-heading">
        <div class="heading-meta">
          <h2>Current avatar</h2>
          {avatar?.id && <span class="identifier">{avatar.id}</span>}
        </div>
        <span>{avatar ? `${avatar.parameterCount} known parameters` : 'Awaiting state'}</span>
      </div>
      <div class="row emotes" role="group" aria-label="Quick emotes">
        {emotes.map((label, emote) => <button type="button" key={emote} title={`Emote ${emote}`}
          onClick={() => void runTool('set_avatar_emote', { emote })}>{label}</button>)}
      </div>
    </section>
    <section class="group">
      <div class="row filters">
        <h2>Parameters</h2>
        <input type="search" aria-label="Search parameters" placeholder="Search parameters" maxLength={120} value={search}
          onInput={event => setSearch(event.currentTarget.value)} />
        <label class="check"><input type="checkbox" checked={writableOnly}
          onChange={event => setWritableOnly(event.currentTarget.checked)} /> Writable only</label>
      </div>
      {state?.parameters.length ? <ul class="parameter-list">
        {state.parameters.map(parameter => <ParameterRow key={`${state.avatarGeneration}:${parameter.name}`}
          parameter={parameter} generation={state.avatarGeneration} runTool={runTool} />)}
      </ul> : <p class="hint">{loading ? 'Loading parameters…' : 'No parameters to display.'}</p>}
      <div class="pagination">
        <button disabled={loading || offset === 0} onClick={() => setOffset(Math.max(0, offset - limit))}>Previous</button>
        <span>{total && offset < total ? `${offset + 1}–${Math.min(offset + limit, total)} of ${total}` : `${total} matches`}</span>
        <button disabled={loading || offset + limit >= total} onClick={() => setOffset(offset + limit)}>Next</button>
      </div>
    </section>
  </>;
}
