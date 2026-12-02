import { applyDocumentTheme, applyHostStyleVariables, type App, type McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { OpenPanel, PanelQuery, PanelSnapshot, PanelState, PanelTab } from '../../src/mcp/panel-state';
import { AvatarTab } from './components/AvatarTab';
import { CameraTab } from './components/CameraTab';
import { ChatboxTab } from './components/ChatboxTab';
import { StatusTab } from './components/StatusTab';
import { formatTime } from './components/format';
import { detectPanelMode, isCancelled, LivePoller, type PanelMode, RpcQueue, rpcErrorDetail, SnapshotOrder, toolRequestMessage } from './rpc';

const tabs = [
  ['avatar', 'Avatar & Params'], ['camera', 'Camera & Dolly'],
  ['chatbox', 'Chatbox & Actions'], ['status', 'Status & OSC'],
] as const;
const pageSize = 50;

export type RunTool = (name: string, args?: Record<string, unknown>, options?: { key?: string; silent?: boolean }) => Promise<boolean>;

function isPanelTab(tab: unknown): tab is PanelTab {
  return tabs.some(([value]) => value === tab);
}

function isSnapshot(value: unknown): value is PanelSnapshot {
  if (!value || typeof value !== 'object') return false;
  const data = value as Record<string, unknown>;
  return data.schemaVersion === 1 && Number.isSafeInteger(data.avatarGeneration) && typeof data.fetchedAt === 'string' &&
    typeof data.status === 'object' && data.status !== null && typeof data.avatar === 'object' && data.avatar !== null;
}

function isPanelState(data: unknown): data is PanelState {
  return isSnapshot(data) && 'parameters' in data && Array.isArray(data.parameters) &&
    'total' in data && typeof data.total === 'number' && 'offset' in data && typeof data.offset === 'number';
}

function isOpenPanel(data: unknown): data is OpenPanel {
  return isSnapshot(data) && 'tab' in data && isPanelTab(data.tab);
}

function actionError(name: string, message: string | undefined): string {
  if (name === 'set_avatar_parameters' && message === 'The active avatar changed before the update was sent. Refresh and try again.') return message;
  if (name === 'send_chatbox_message' && message && /^Chatbox rate limit exceeded\. Retry in [\d.]+ seconds\.$/u.test(message)) return message;
  return name === 'stop_all_inputs' ? 'Could not stop all inputs. Try again.' : 'VRChat could not complete the action. Try again.';
}

function withDetail(message: string, error: unknown): string {
  const detail = rpcErrorDetail(error);
  return detail ? `${message} (${detail})` : message;
}

const noServerTools = 'This host does not let the panel call VRChat tools or send chat messages, so the panel is read-only. ' +
  'It shows the state from when it was opened. Ask Claude to run the tool instead.';
const chatMode = 'This host does not let the panel call VRChat tools directly. Actions are sent to Claude as chat messages, ' +
  'and the state shown is from when the panel was opened.';

export function ControlPanel({ app }: { app: App }) {
  const queue = useMemo(() => new RpcQueue(), []);
  const order = useMemo(() => new SnapshotOrder(), []);
  const [tab, setTab] = useState<PanelTab>('avatar');
  const [initial, setInitial] = useState<OpenPanel>();
  const [snapshot, setSnapshot] = useState<{ state: PanelState; query: PanelQuery }>();
  const [lastCamera, setLastCamera] = useState<{ camera?: PanelState['camera']; cameraRanges?: PanelState['cameraRanges'] }>();
  const [host, setHost] = useState<McpUiHostContext>();
  const [ready, setReady] = useState(false);
  // Decided after connecting: direct tools/call, actions relayed through chat, or read-only.
  const [mode, setMode] = useState<PanelMode>();
  const toolsAvailable = mode === 'direct';
  const actionsAvailable = mode === 'direct' || mode === 'chat';
  const [live, setLive] = useState(false);
  const [loading, setLoading] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [panelError, setPanelError] = useState('');
  const [snapshotError, setSnapshotError] = useState('');
  const [action, setAction] = useState<{ text: string; error?: boolean }>();
  const [search, setSearch] = useState('');
  const [writableOnly, setWritableOnly] = useState(false);
  const [offset, setOffset] = useState(0);
  const [showLocal, setShowLocal] = useState(false);
  const tabChosen = useRef(false);
  const latestAction = useRef(0);
  const active = useRef(true);
  const visibleGeneration = useRef(0);
  const lastState = useRef<PanelState | undefined>(undefined);

  const query = useMemo<PanelQuery>(() => ({
    ...(tab === 'avatar' && { search, writableOnly, offset, includeLocalAvatars: showLocal }),
    limit: pageSize, includeCamera: tab === 'camera', includeRecentOsc: tab === 'status',
  }), [tab, search, writableOnly, offset, showLocal]);
  const currentQuery = useRef(query);
  currentQuery.current = query;

  const refresh = useCallback(async (request: PanelQuery = currentQuery.current) => {
    const seq = order.issue();
    setLoading(true);
    try {
      const result = await queue.run(signal => app.callServerTool({ name: 'ui_get_panel_state', arguments: request }, { signal }));
      if (result.isError) {
        const block = result.content.find(item => item.type === 'text');
        throw new Error(block?.type === 'text' ? block.text : 'The server returned an error.');
      }
      if (!isPanelState(result.structuredContent)) throw new Error('Invalid panel response.');
      const next = result.structuredContent;
      if (!active.current || next.avatarGeneration < visibleGeneration.current || !order.accept(seq, next.avatarGeneration)) return;
      lastState.current = next;
      visibleGeneration.current = next.avatarGeneration;
      setSnapshot({ state: next, query: request });
      if (next.camera !== undefined || next.cameraRanges !== undefined) {
        setLastCamera({ camera: next.camera, cameraRanges: next.cameraRanges });
      }
      setSnapshotError('');
    } catch (error) {
      if (!active.current || isCancelled(error) || !order.isCurrent(seq)) return;
      console.warn('[vrchat-panel] ui_get_panel_state failed', error);
      setSnapshotError(withDetail('Could not refresh VRChat state.', error));
      throw error;
    } finally {
      if (active.current && order.isCurrent(seq)) setLoading(false);
    }
  }, [app, order, queue]);

  const poller = useMemo(() => new LivePoller(refresh, () => {
    setLive(false);
    setAction({ text: 'Live refresh paused after 10 minutes of inactivity.' });
  }), [refresh]);

  useEffect(() => {
    function visibility() { poller.setHidden(document.hidden); }
    function activity() { poller.activity(); }
    const previousStyles = new Set<string>();
    function hostChanged(context: McpUiHostContext | undefined) {
      if (!active.current) return;
      setHost(context);
      if (context?.theme) applyDocumentTheme(context.theme);
      const root = document.documentElement;
      const variables = context?.styles?.variables;
      for (const key of previousStyles) if (!(key in (variables ?? {}))) root.style.removeProperty(key);
      previousStyles.clear();
      if (variables) {
        for (const key of Object.keys(variables)) previousStyles.add(key);
        applyHostStyleVariables(variables);
      }
      const insets = context?.safeAreaInsets;
      for (const side of ['top', 'right', 'bottom', 'left'] as const) {
        root.style.setProperty(`--safe-${side}`, `${Math.max(0, insets?.[side] ?? 0)}px`);
      }
      const dims = context?.containerDimensions;
      const maxHeight = dims ? ('height' in dims ? dims.height : dims.maxHeight) : undefined;
      if (typeof maxHeight === 'number' && Number.isFinite(maxHeight) && maxHeight > 0) {
        root.style.setProperty('--host-max-height', `${Math.floor(maxHeight)}px`);
      } else {
        root.style.removeProperty('--host-max-height');
      }
    }
    function dispose() {
      active.current = false;
      poller.setLive(false);
      queue.close();
      document.removeEventListener('visibilitychange', visibility);
      document.removeEventListener('pointerdown', activity);
      document.removeEventListener('keydown', activity);
      document.removeEventListener('input', activity);
    }

    app.ontoolinput = ({ arguments: args }) => {
      if (active.current && !tabChosen.current && isPanelTab(args?.tab)) setTab(args.tab);
    };
    app.ontoolresult = result => {
      if (!active.current) return;
      if (result.isError) { setPanelError('The request to open the panel failed.'); return; }
      if (!isOpenPanel(result.structuredContent)) return;
      const snapshot = result.structuredContent;
      if (!tabChosen.current) setTab(snapshot.tab);
      if (lastState.current || snapshot.avatarGeneration < visibleGeneration.current) return;
      visibleGeneration.current = snapshot.avatarGeneration;
      setInitial(snapshot);
    };
    app.ontoolcancelled = () => {
      if (active.current) setPanelError('The request to open the panel was cancelled.');
    };
    app.onhostcontextchanged = () => hostChanged(app.getHostContext());
    app.onteardown = () => {
      dispose();
      setReady(false);
      setLive(false);
      setLoading(false);
      setStopping(false);
      setPanelError('The host closed the VRChat panel.');
      return {};
    };

    document.addEventListener('visibilitychange', visibility);
    document.addEventListener('pointerdown', activity);
    document.addEventListener('keydown', activity);
    document.addEventListener('input', activity);
    visibility();
    void app.connect(undefined, { timeout: 10_000 }).then(() => {
      if (!active.current) return;
      hostChanged(app.getHostContext());
      setReady(true);
      return detectPanelMode(app.getHostCapabilities(), async () => {
        const result = await app.callServerTool({ name: 'ui_get_panel_state', arguments: { limit: 1 } }, { timeout: 5_000 });
        if (result.isError || !isPanelState(result.structuredContent)) throw new Error('Probe failed.');
      }).then(next => {
        if (!active.current) return;
        if (next !== 'direct') console.info(`[vrchat-panel] server tools unavailable; panel mode: ${next}`);
        setMode(next);
      });
    }).catch(() => {
      if (active.current) setPanelError('Could not connect to the MCP host.');
    });
    return dispose;
  }, [app, poller, queue]);

  useEffect(() => {
    if (ready && toolsAvailable) void refresh(query).catch(() => {});
  }, [ready, toolsAvailable, query, refresh]);

  const runTool: RunTool = async (name, args = {}, options) => {
    const operation = options?.silent ? latestAction.current : ++latestAction.current;
    const emergency = name === 'stop_all_inputs';
    if (emergency) {
      queue.cancelInputs();
      setStopping(true);
    }
    if (!options?.silent) setAction(undefined);
    if (mode === 'chat') {
      try {
        // The queue keeps the slider debounce, so dragging sends one message rather than dozens.
        const result = await queue.run(() => app.sendMessage({ role: 'user', content: [{ type: 'text', text: toolRequestMessage(name, args) }] }),
          { key: options?.key, emergency, input: name === 'trigger_input_button' });
        if (result.isError) throw new Error('The host rejected the message.');
        if (active.current) setAction({ text: emergency ? 'Asked Claude to stop all inputs.' : 'Sent to Claude.' });
        return active.current;
      } catch (error) {
        if (active.current && !isCancelled(error)) setAction({ text: withDetail('Could not send the request to Claude.', error), error: true });
        return false;
      } finally {
        if (emergency && active.current) setStopping(false);
      }
    }
    if (!toolsAvailable) {
      if (active.current) setAction({ text: noServerTools, error: true });
      if (emergency && active.current) setStopping(false);
      return false;
    }
    try {
      const result = await queue.run(signal => app.callServerTool({ name, arguments: args }, { signal }), {
        key: options?.key, emergency, input: name === 'trigger_input_button',
      });
      if (result.isError) {
        const block = result.content.find(item => item.type === 'text');
        throw new Error(actionError(name, block?.type === 'text' ? block.text : undefined), { cause: 'server' });
      }
      if (active.current && !options?.silent && (operation === latestAction.current || emergency)) {
        setAction({ text: emergency ? 'All inputs stopped.' : 'Command sent.' });
      }
      return active.current;
    } catch (error) {
      if (active.current && !options?.silent && !isCancelled(error) && (operation === latestAction.current || emergency)) {
        // Server tool errors are already mapped to a user message. Anything else came from the host bridge.
        const fromServer = error instanceof Error && error.cause === 'server';
        if (!fromServer) console.warn(`[vrchat-panel] ${name} failed`, error);
        setAction({ text: fromServer ? error.message :
          error instanceof Error && error.name === 'TimeoutError' ? 'The request timed out.' :
          withDetail(actionError(name, undefined), error), error: true });
      }
      return false;
    } finally {
      if (emergency && active.current) setStopping(false);
    }
  };

  function selectTab(next: PanelTab) {
    tabChosen.current = true;
    setTab(next);
  }

  function reloadLocal() {
    if (!toolsAvailable) return;
    const request = { ...currentQuery.current, includeLocalAvatars: true };
    void refresh({ ...request, reloadLocalAvatars: true }).then(() => {
      if (active.current) setShowLocal(true);
    }).catch(() => {});
  }

  const state = snapshot?.state;
  const initialPanel = isPanelState(initial) ? initial : undefined;
  // Without direct tool calls the panel never refreshes, so it falls back to the state sent with the open result.
  const opened = !toolsAvailable ? initialPanel : undefined;
  const avatarState = snapshot?.query.search === query.search && snapshot?.query.offset === query.offset &&
    snapshot?.query.writableOnly === query.writableOnly ? state : opened;
  const camera = state?.camera ?? lastCamera?.camera ?? initialPanel?.camera;
  const cameraRanges = state?.cameraRanges ?? lastCamera?.cameraRanges ?? initialPanel?.cameraRanges;
  const data = state ?? initial;
  const caps = ready ? app.getHostCapabilities() : undefined;
  async function toggleFullscreen() {
    try {
      const result = await app.requestDisplayMode({ mode: host?.displayMode === 'fullscreen' ? 'inline' : 'fullscreen' });
      if (active.current) setHost(context => ({ ...context, displayMode: result.mode }));
    } catch {
      if (active.current) setAction({ text: 'The host could not change the display mode.', error: true });
    }
  }

  async function attachState() {
    if (!data) return;
    try {
      const { schemaVersion, fetchedAt, avatarGeneration, status, avatar } = data;
      await app.updateModelContext({ structuredContent: { schemaVersion, fetchedAt, avatarGeneration, status, avatar } });
      if (active.current) setAction({ text: 'VRChat state attached.' });
    } catch {
      if (active.current) setAction({ text: 'Could not attach VRChat state.', error: true });
    }
  }

  return <main class="panel">
    <header class="panel-header">
      <div class="identity">
        <div class="title-line">
          <h1>VRChat <span>Control Panel</span></h1>
          <span class="avatar-name">{data?.avatar.name ?? (data?.avatar.id ? 'Unnamed avatar' : 'No avatar reported')}</span>
        </div>
        <div class="connection-line">
          <span class={`connection-dot ${data?.status.oscqueryConnected ? 'online' : ''}`} aria-hidden="true" />
          <span>{data ? `OSCQuery ${data.status.oscqueryConnected ? 'connected' : 'disconnected'}` : ready ? 'Waiting for state' : 'MCP host'}</span>
          <span class="received">Last OSC {formatTime(data?.status.lastReceivedAt)}</span>
        </div>
      </div>
      <button class="danger stop" disabled={!actionsAvailable || stopping} onClick={() => void runTool('stop_all_inputs')}>
        {mode === 'chat' ? (stopping ? 'Requesting Stop…' : 'Request Stop Inputs') : (stopping ? 'Stopping…' : 'Stop All Inputs')}
      </button>
    </header>
    <div class="toolbar">
      <button disabled={!toolsAvailable || loading} onClick={() => void refresh().catch(() => {})}>{loading ? 'Refreshing…' : 'Refresh'}</button>
      <label class="check"><input type="checkbox" checked={live} disabled={!toolsAvailable} onChange={event => {
        setLive(event.currentTarget.checked);
        poller.setLive(event.currentTarget.checked);
      }} /> Live</label>
      {ready && host?.availableDisplayModes?.includes('fullscreen') && <button onClick={() => void toggleFullscreen()}>
        {host.displayMode === 'fullscreen' ? 'Exit Fullscreen' : 'Fullscreen'}
      </button>}
      {caps?.updateModelContext && <button disabled={!data} onClick={() => void attachState()}>Attach State</button>}
      <span class="updated" aria-live="polite">Updated {formatTime(data?.fetchedAt)}</span>
    </div>
    {mode === 'readonly' && <p class="banner" role="status">{noServerTools}</p>}
    {mode === 'chat' && <p class="banner" role="status">{chatMode}</p>}
    {(panelError || snapshotError) && <p class="banner error" role="alert">{[panelError, snapshotError].filter(Boolean).join(' ')}</p>}
    {action && <p class={`banner${action.error ? ' error' : ''}`} role={action.error ? 'alert' : 'status'}>{action.text}</p>}

    <div class="tabs" role="tablist" aria-label="Control panel">
      {tabs.map(([id, label], index) => <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={tab === id}
        aria-controls="tab-content" tabIndex={tab === id ? 0 : -1} onClick={() => selectTab(id)} onKeyDown={event => {
          const positions: Record<string, number> = { ArrowRight: (index + 1) % tabs.length,
            ArrowLeft: (index - 1 + tabs.length) % tabs.length, Home: 0, End: tabs.length - 1 };
          const position = positions[event.key];
          const next = position === undefined ? undefined : tabs[position]?.[0];
          if (!next) return;
          event.preventDefault();
          selectTab(next);
          document.getElementById(`tab-${next}`)?.focus();
        }}>{label}</button>)}
    </div>
    <section class="tab-content" id="tab-content" role="tabpanel" aria-labelledby={`tab-${tab}`}>
      <fieldset class="tab-fields" disabled={!actionsAvailable || stopping}>
        {tab === 'avatar' && <AvatarTab state={avatarState} avatar={data?.avatar} search={search} writableOnly={writableOnly} offset={offset}
          limit={pageSize} loading={loading} directTools={toolsAvailable} runTool={runTool} refresh={() => void refresh().catch(() => {})}
          reloadLocal={reloadLocal} setOffset={setOffset} setSearch={value => { setOffset(0); setSearch(value); }}
          setWritableOnly={value => { setOffset(0); setWritableOnly(value); }} />}
        {tab === 'camera' && <CameraTab camera={camera} cameraRanges={cameraRanges} runTool={runTool} />}
        {tab === 'chatbox' && <ChatboxTab runTool={runTool} directTools={toolsAvailable} draftByDefault={data?.status.chatboxDraftByDefault} />}
        {tab === 'status' && <StatusTab status={data?.status} recent={state?.recentOsc} />}
      </fieldset>
    </section>
  </main>;
}
