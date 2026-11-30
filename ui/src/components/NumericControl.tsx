import { useEffect, useRef, useState } from 'preact/hooks';

interface Props {
  label: string;
  value: number | undefined;
  min: number;
  max: number;
  step: number;
  slider?: boolean;
  onWrite(value: number): Promise<boolean>;
}

export function NumericControl({ label, value, min, max, step, slider, onWrite }: Props) {
  const [draft, setDraft] = useState(value?.toString() ?? '');
  const revision = useRef(0);
  const editing = useRef(false);
  const previous = useRef(value);
  const lastWrite = useRef(value);
  useEffect(() => {
    previous.current = value;
    if (!editing.current) {
      lastWrite.current = value;
      setDraft(value?.toString() ?? '');
    }
  }, [value]);

  async function send(next: number) {
    const operation = ++revision.current;
    setDraft(String(next));
    lastWrite.current = next;
    if (!await onWrite(next) && operation === revision.current && !editing.current) {
      lastWrite.current = previous.current;
      setDraft(previous.current?.toString() ?? '');
    }
  }

  const parsed = draft.trim() === '' ? undefined : Number(draft);
  function commit() {
    editing.current = false;
    if (parsed === undefined || !Number.isFinite(parsed) || parsed < min || parsed > max || (step === 1 && !Number.isInteger(parsed))) {
      setDraft(lastWrite.current?.toString() ?? '');
      return;
    }
    if (parsed !== lastWrite.current) void send(parsed);
  }

  const sliderValue = parsed !== undefined && Number.isFinite(parsed) ? parsed : value ?? 0;
  return <div class={`numeric${slider ? ' with-slider' : ''}`}>
    {slider && min < max && <input type="range" aria-label={`${label} slider`} min={min} max={max} step={step}
      value={Math.max(min, Math.min(max, sliderValue))} onInput={event => void send(event.currentTarget.valueAsNumber)} />}
    {!slider && <button type="button" aria-label={`Decrease ${label}`} disabled={sliderValue <= min}
      onClick={() => void send(Math.max(min, Math.min(max, sliderValue - step)))}>−</button>}
    <input type="number" aria-label={label} value={draft} min={min} max={max} step={slider ? 'any' : step}
      onFocus={() => { editing.current = true; }} onInput={event => setDraft(event.currentTarget.value)}
      onBlur={commit} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
    {!slider && <button type="button" aria-label={`Increase ${label}`} disabled={sliderValue >= max}
      onClick={() => void send(Math.max(min, Math.min(max, sliderValue + step)))}>+</button>}
  </div>;
}
