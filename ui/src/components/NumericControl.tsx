import { useEffect, useRef, useState } from 'preact/hooks';

interface Props {
  label: string;
  value: number | undefined;
  min: number;
  max: number;
  step: number;
  slider?: boolean;
  integer?: boolean;
  onWrite(value: number): Promise<boolean>;
}

export function clampToBounds(value: number | undefined, min: number, max: number): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return value;
  return min <= max ? Math.max(min, Math.min(max, value)) : value;
}

export function isValidNumericValue(value: number | undefined, min: number, max: number, integer = false): value is number {
  return value !== undefined && Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value));
}

export function NumericControl({ label, value, min, max, step, slider, integer = false, onWrite }: Props) {
  const [draft, setDraft] = useState(clampToBounds(value, min, max)?.toString() ?? '');
  const revision = useRef(0);
  const editing = useRef(false);
  const previous = useRef(value);
  const lastWrite = useRef(clampToBounds(value, min, max));
  const bounds = useRef({ min, max });
  bounds.current = { min, max };
  useEffect(() => {
    previous.current = value;
    if (!editing.current) {
      const reconciled = clampToBounds(value, min, max);
      lastWrite.current = reconciled;
      setDraft(reconciled?.toString() ?? '');
    }
  }, [value, min, max]);

  async function send(next: number) {
    const operation = ++revision.current;
    setDraft(String(next));
    lastWrite.current = next;
    if (!await onWrite(next) && operation === revision.current && !editing.current) {
      const fallback = clampToBounds(previous.current, bounds.current.min, bounds.current.max);
      lastWrite.current = fallback;
      setDraft(fallback?.toString() ?? '');
    }
  }

  const parsed = draft.trim() === '' ? undefined : Number(draft);
  function commit() {
    editing.current = false;
    if (!isValidNumericValue(parsed, min, max, integer)) {
      const fallback = clampToBounds(lastWrite.current, min, max);
      lastWrite.current = fallback;
      setDraft(fallback?.toString() ?? '');
      return;
    }
    if (parsed !== lastWrite.current) void send(parsed);
  }

  const sliderValue = parsed !== undefined && Number.isFinite(parsed) ? parsed : value ?? min;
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
