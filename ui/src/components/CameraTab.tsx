import { useEffect, useState } from 'preact/hooks';
import type { PanelState } from '../../../src/mcp/panel-state';
import type { RunTool } from '../App';
import { NumericControl } from './NumericControl';

const modes = ['Off', 'Photo', 'Stream', 'Emoji', 'Multilayer', 'Print', 'Drone'];
const toggles = [['Lock', 'Lock'], ['LocalPlayer', 'Local player'], ['RemotePlayer', 'Remote players'],
  ['Environment', 'Environment'], ['GreenScreen', 'Green screen'], ['LookAtMe', 'Look at me'],
  ['SmoothMovement', 'Smooth movement'], ['ShowUIInCamera', 'Show UI'], ['Flying', 'Flying'],
  ['ShowFocus', 'Show focus']] as const;
const sliders = [['Zoom', 'Zoom', 0, 1], ['Exposure', 'Exposure', -1, 1], ['FocalDistance', 'Focal distance', 0, 1],
  ['Aperture', 'Aperture', 0, 1], ['Saturation', 'Saturation', 0, 1], ['FlySpeed', 'Fly speed', 0, 1]] as const;

function CameraToggle({ label, value, write }: { label: string; value: boolean | undefined; write(next: boolean): Promise<boolean> }) {
  const [checked, setChecked] = useState(value ?? false);
  const [pending, setPending] = useState(false);
  useEffect(() => setChecked(value ?? false), [value]);
  return <label class="check"><input type="checkbox" checked={checked} disabled={pending} onChange={async event => {
    const next = event.currentTarget.checked;
    setChecked(next);
    setPending(true);
    if (!await write(next)) setChecked(value ?? false);
    setPending(false);
  }} /> {label}</label>;
}

export function CameraTab({ camera, runTool }: { camera: PanelState['camera']; runTool: RunTool }) {
  const reportedMode = camera?.['/usercamera/Mode'];
  const [mode, setMode] = useState(typeof reportedMode === 'number' ? String(reportedMode) : '');
  const [settingMode, setSettingMode] = useState(false);
  const [delay, setDelay] = useState('3');
  useEffect(() => setMode(typeof reportedMode === 'number' ? String(reportedMode) : ''), [reportedMode]);
  const delaySeconds = delay.trim() ? Number(delay) : NaN;
  const validDelay = delaySeconds >= 0 && Number.isFinite(Math.fround(delaySeconds));
  return <>
    <section class="group">
      <h2>User camera</h2>
      <div class="row camera-bar">
        <label class="inline-field">Mode
          <select aria-label="Camera mode" value={mode} disabled={settingMode} onChange={async event => {
            const next = event.currentTarget.value;
            setMode(next);
            setSettingMode(true);
            if (!await runTool('control_user_camera', { mode: Number(next) })) setMode(mode);
            setSettingMode(false);
          }}>
            <option value="" disabled>Select mode</option>
            {modes.map((name, index) => <option key={name} value={index}>{index} · {name}</option>)}
          </select>
        </label>
        {([['Capture', 'Capture'], ['CaptureDelayed', 'Capture delayed'], ['Close', 'Close']] as const).map(([action, label]) =>
          <button key={action} disabled={settingMode} onClick={() => void runTool('control_user_camera', { action })}>{label}</button>)}
      </div>
    </section>
    <section class="group">
      <h2>Camera settings</h2>
      <div class="check-grid">
        {toggles.map(([name, label]) => {
          const value = camera?.[`/usercamera/${name}`];
          return <CameraToggle key={name} label={label} value={typeof value === 'boolean' ? value : value === 1 ? true : value === 0 ? false : undefined}
            write={next => runTool('control_user_camera', { toggles: { [name]: next } })} />;
        })}
      </div>
      <div class="slider-grid">
        {sliders.map(([name, label, min, max]) => {
          const value = camera?.[`/usercamera/${name}`];
          return <div class="setting" key={name}>
            <span>{label}</span>
            <NumericControl label={label} slider value={typeof value === 'number' ? value : undefined} min={min} max={max} step={0.01}
              onWrite={next => runTool('control_user_camera', { sliders: { [name]: next } }, { key: `camera:${name}` })} />
          </div>;
        })}
      </div>
    </section>
    <section class="group">
      <h2>Camera dolly</h2>
      <div class="row">
        <button onClick={() => void runTool('control_camera_dolly', { action: 'play' })}>Play</button>
        <button onClick={() => void runTool('control_camera_dolly', { action: 'stop' })}>Stop</button>
        <button onClick={() => void runTool('control_camera_dolly', { action: 'export_local' })}>Export local</button>
        <label class="delay">Delay (s) <input type="number" min="0" step="any" value={delay}
          onInput={event => setDelay(event.currentTarget.value)} /></label>
        <button disabled={!validDelay} onClick={() => void runTool('control_camera_dolly', { action: 'play_delayed', delaySeconds })}>Play delayed</button>
      </div>
    </section>
  </>;
}
