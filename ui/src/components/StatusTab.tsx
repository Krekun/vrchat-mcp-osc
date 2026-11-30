import type { PanelSnapshot, PanelState } from '../../../src/mcp/panel-state';
import { formatTime, formatValue } from './format';

export function StatusTab({ status, recent }: { status?: PanelSnapshot['status']; recent?: PanelState['recentOsc'] }) {
  return <>
    <section class="group">
      <h2>Connection status</h2>
      <dl class="status-list">
        <div><dt>OSCQuery</dt><dd>{status ? status.oscqueryConnected ? 'Connected' : 'Disconnected' : '—'}</dd></div>
        <div><dt>VRChat OSC port</dt><dd>{status?.vrcOscPort ?? '—'}</dd></div>
        <div><dt>Listening port</dt><dd>{status?.listenPort ?? '—'}</dd></div>
        <div><dt>Local profile</dt><dd>{status ? status.hasLocalProfile ? 'Available' : 'Unavailable' : '—'}</dd></div>
        <div><dt>Last received</dt><dd>{formatTime(status?.lastReceivedAt)}</dd></div>
      </dl>
    </section>
    <section class="group">
      <div class="section-heading"><h2>Recent OSC</h2><span>{recent?.length ?? 0} of 50</span></div>
      {recent?.length ? <ul class="osc-log">{recent.map(({ address, value, receivedAt }, index) => <li key={`${receivedAt}-${index}`}>
        <time dateTime={receivedAt}>{formatTime(receivedAt)}</time>
        <code>{address}</code>
        <output>{address.startsWith('/chatbox/') ? '[redacted]' : formatValue(value)}</output>
      </li>)}</ul> : <p class="hint">No OSC messages to display.</p>}
    </section>
  </>;
}
