import { useEffect, useRef, useState } from 'preact/hooks';
import { prepareChatboxMessage } from '../../../src/state/chatbox-limiter';
import type { RunTool } from '../App';

const buttons = [['Jump', 'Jump'], ['Voice', 'Voice'], ['Run', 'Run'], ['QuickMenuToggleLeft', 'Left quick menu'],
  ['QuickMenuToggleRight', 'Right quick menu'], ['AFKToggle', 'Toggle AFK']] as const;

export function initialChatboxDeliveryMode(draftByDefault?: boolean): 'draft' | 'send' {
  return draftByDefault ? 'draft' : 'send';
}

export function buildChatboxSendArgs({
  message,
  mode,
  modeTouched,
  draftByDefault,
  notification,
  truncate,
}: {
  message: string;
  mode: 'draft' | 'send';
  modeTouched: boolean;
  draftByDefault?: boolean;
  notification: boolean;
  truncate: boolean;
}): {
  message: string;
  send_immediately?: boolean;
  notification: boolean;
  truncate: boolean;
} {
  if (!modeTouched && draftByDefault === undefined) {
    return { message, notification, truncate };
  }
  return { message, send_immediately: mode === 'send', notification, truncate };
}

export function ChatboxTab({
  runTool,
  directTools,
  draftByDefault,
}: {
  runTool: RunTool;
  directTools: boolean;
  draftByDefault?: boolean;
}) {
  const [message, setMessage] = useState('');
  const [mode, setMode] = useState<'draft' | 'send'>(() => initialChatboxDeliveryMode(draftByDefault));
  const [notification, setNotification] = useState(true);
  const [truncate, setTruncate] = useState(false);
  const [typing, setTyping] = useState(false);
  const [typingPending, setTypingPending] = useState(false);
  const [sending, setSending] = useState(false);
  const modeTouched = useRef(false);
  const typingSent = useRef(false);
  const typingOp = useRef(0);
  const runToolRef = useRef(runTool);
  runToolRef.current = runTool;
  const directToolsRef = useRef(directTools);
  directToolsRef.current = directTools;

  async function syncTyping(next: boolean, silent = false) {
    const op = ++typingOp.current;
    const previous = typingSent.current;
    typingSent.current = next;
    setTyping(next);
    if (!silent) setTypingPending(true);
    const ok = await runToolRef.current('set_chatbox_typing', { typing: next }, { key: 'chatbox:typing', silent });
    if (op === typingOp.current) {
      if (!ok) {
        typingSent.current = previous;
        setTyping(previous);
      }
      if (!silent) setTypingPending(false);
    }
  }

  useEffect(() => {
    if (!modeTouched.current) setMode(initialChatboxDeliveryMode(draftByDefault));
  }, [draftByDefault]);

  useEffect(() => () => {
    if (directToolsRef.current && typingSent.current) {
      typingSent.current = false;
      void runToolRef.current('set_chatbox_typing', { typing: false }, { key: 'chatbox:typing', silent: true });
    }
  }, []);

  const normalized = message.replace(/\r\n?/g, '\n');
  const count = Array.from(normalized).length;
  const lines = normalized.split('\n').length;
  let validation = '';
  try {
    const prepared = prepareChatboxMessage(message, truncate);
    if (prepared.truncated) validation = `VRChat will receive ${prepared.characters} code points on ${prepared.lines} lines.`;
  } catch (error) {
    validation = error instanceof Error ? error.message : 'Invalid chatbox message.';
  }
  const invalid = normalized.includes('\0') || (!truncate && (count > 144 || lines > 9));
  return <>
    <section class="group">
      <h2>Chatbox</h2>
      <label class="stack">Message
        <textarea rows={3} value={message} aria-describedby="chat-count" aria-invalid={invalid}
          onInput={event => {
            const next = event.currentTarget.value;
            setMessage(next);
            if (!directToolsRef.current) return;
            const hasText = next.trim().length > 0;
            if (hasText !== typingSent.current) void syncTyping(hasText, true);
          }} />
      </label>
      <p class={invalid ? 'validation error-text' : 'validation'} id="chat-count">
        {count}/144 code points · {lines}/9 lines{validation && ` · ${validation}`}
      </p>
      <div class="row chat-options">
        <label class="stack">Delivery
          <select value={mode} onChange={event => {
            modeTouched.current = true;
            setMode(event.currentTarget.value === 'draft' ? 'draft' : 'send');
          }}>
            <option value="draft">Draft</option>
            <option value="send">Send immediately</option>
          </select>
        </label>
        <label class="check"><input type="checkbox" checked={notification}
          onChange={event => setNotification(event.currentTarget.checked)} /> Notification sound</label>
        <label class="check"><input type="checkbox" checked={truncate}
          onChange={event => setTruncate(event.currentTarget.checked)} /> Truncate</label>
        <label class="check"><input type="checkbox" checked={typing} disabled={typingPending} onChange={event => {
          void syncTyping(event.currentTarget.checked, false);
        }} /> Typing</label>
      </div>
      <button class="primary" disabled={sending || !message.trim() || invalid} onClick={async () => {
        setSending(true);
        const args = buildChatboxSendArgs({
          message,
          mode,
          modeTouched: modeTouched.current,
          draftByDefault,
          notification,
          truncate,
        });
        if (await runTool('send_chatbox_message', args)) {
          setMessage(current => current === message ? '' : current);
          if (directToolsRef.current && typingSent.current) void syncTyping(false, true);
        }
        setSending(false);
      }}>{sending ? 'Sending…' : mode === 'send' ? 'Send message' : 'Send draft'}</button>
    </section>
    <section class="group">
      <h2>Input taps</h2>
      <div class="row">
        {buttons.map(([button, label]) => <button key={button}
          onClick={() => void runTool('trigger_input_button', { button, action: 'tap' })}>{label}</button>)}
      </div>
    </section>
  </>;
}
