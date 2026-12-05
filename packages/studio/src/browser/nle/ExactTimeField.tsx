import {
  compareExactTemporalValues, exactTemporalRational, exactTemporalValue, multiplyRational,
  parseNonnegativeRationalSeconds, rational, type ExactTemporalValue, type Rational, type TemporalRate,
} from "@hypit/temporal/algebra";
import type { NleInspectorTimeRange } from "@hypit/nle/surface";
import { useId, useRef, useState, type FocusEvent } from "react";
import { Row, TextField } from "./controls.js";

function displayTime({ numerator, denominator }: Rational, places: number): string {
  const scale = 10n ** BigInt(places);
  const rounded = (2n * numerator * scale + denominator) / (2n * denominator);
  const fraction = String(rounded % scale).padStart(places, "0").replace(/0+$/u, "");
  return fraction === "" ? String(rounded / scale) : `${rounded / scale}.${fraction}`;
}

function displayAmount(value: ExactTemporalValue, rate?: TemporalRate): Rational {
  const seconds = exactTemporalRational(value);
  return rate === undefined ? seconds : multiplyRational(seconds, rational(BigInt(rate.numerator), BigInt(rate.denominator)));
}

function parseTime(text: string, rate?: TemporalRate): ExactTemporalValue | undefined {
  const amount = parseNonnegativeRationalSeconds(text);
  if (amount === undefined) return undefined;
  try {
    return exactTemporalValue(rate === undefined ? amount
      : multiplyRational(amount, rational(BigInt(rate.denominator), BigInt(rate.numerator))));
  } catch { return undefined; }
}

function fractionTime(value: ExactTemporalValue): string {
  const { numerator, denominator } = exactTemporalRational(value);
  return `${numerator}/${denominator}`;
}

type TimeInputProps = {
  readonly label: string;
  readonly value: ExactTemporalValue | null;
  readonly text?: string | undefined;
  readonly errorId?: string | undefined;
  readonly disabled: boolean;
  readonly places?: number;
  readonly rate?: TemporalRate | undefined;
  readonly unit?: "s" | "f";
  readonly onCancel?: () => void;
  readonly onCommit: (text: string) => void;
};

function ExactTimeInput({ value, text, errorId, places = 3, rate, ...input }: TimeInputProps) {
  const display = value === null ? "" : displayTime(displayAmount(value, rate), places);
  return <TextField {...input} size="short" value={text ?? display} commitEqualInput
    title={value === null ? undefined : `精确值 ${fractionTime(value)} s`}
    invalid={errorId === undefined ? undefined : true} describedBy={errorId}/>;
}

export function ExactTimeField({ label, value, disabled, rate, positive, onEdit }: {
  readonly label: string;
  readonly value: ExactTemporalValue;
  readonly disabled: boolean;
  readonly rate: TemporalRate | undefined;
  readonly positive: boolean;
  readonly onEdit: (value: ExactTemporalValue) => void | Promise<void>;
}) {
  const [draft, setDraft] = useState<{ base: string; text?: string; error?: string; preview?: ExactTemporalValue }>();
  const errorId = useId();
  const base = fractionTime(value);
  const current = draft?.base === base ? draft : undefined;
  const unit = rate === undefined ? "秒" : "帧";
  function submit(text: string) {
    const next = parseTime(text, rate);
    if (next === undefined || positive && BigInt(next.ticks) === 0n) {
      setDraft({ base, text, error: `请输入有效的${positive ? "正" : "非负"}${unit}数，例如 0.125 或 1/8。` });
      return;
    }
    if (compareExactTemporalValues(value, next) === 0) { setDraft(undefined); return; }
    const submission = { base, preview: next };
    setDraft(submission);
    const settle = () => setDraft(draft => draft === submission ? undefined : draft);
    void Promise.resolve(onEdit(next)).then(settle, settle);
  }
  return <Row label={label}>
    <ExactTimeInput label={`${label}（${unit}）`} value={current?.preview ?? value} text={current?.text} rate={rate}
      unit={rate === undefined ? "s" : "f"}
      disabled={disabled || current?.preview !== undefined} errorId={current?.error === undefined ? undefined : errorId}
      onCancel={() => setDraft(undefined)} onCommit={submit}/>
    {current?.error !== undefined && <span id={errorId} className="nle-exact-time-error" role="alert">{current.error}</span>}
  </Row>;
}

export function useExactTimeRange(value: NleInspectorTimeRange | null, disabled: boolean,
  onEdit: (value: NleInspectorTimeRange | null) => void | Promise<void>) {
  const base = value === null ? "" : `${fractionTime(value.start)} ${fractionTime(value.end)}`;
  const draft = useRef<{ base: string; start?: string; end?: string; error?: string | undefined; preview?: NleInspectorTimeRange | null }>(undefined);
  const [, redraw] = useState(0);
  const errorId = useId();
  const current = draft.current?.base === base ? draft.current : undefined;
  const preview = current?.preview !== undefined ? current.preview : value;
  let places = 3;
  if (preview !== null) {
    const start = exactTemporalRational(preview.start), end = exactTemporalRational(preview.end);
    while (places < 32 && displayTime(start, places) === displayTime(end, places)) places++;
  }
  function setDraft(next: typeof draft.current) {
    draft.current = next;
    redraw(version => version + 1);
  }
  function finish() {
    const edit = draft.current;
    if (disabled || edit?.base !== base || edit.preview !== undefined) return;
    const start = edit.start === undefined ? value?.start : parseTime(edit.start);
    const end = edit.end === undefined ? value?.end : parseTime(edit.end);
    const startBlank = edit.start?.trim() === "" || (edit.start === undefined && value === null);
    const endBlank = edit.end?.trim() === "" || (edit.end === undefined && value === null);
    let next: NleInspectorTimeRange | null;
    if (startBlank && endBlank) next = null;
    else if (startBlank || endBlank || start === undefined || end === undefined) {
      setDraft({ ...edit, error: "请填齐有效的开始和结束，或将两格都留空。" });
      return;
    } else if (compareExactTemporalValues(start, end) >= 0) {
      setDraft({ ...edit, error: "结束必须晚于开始。" });
      return;
    } else next = { start, end };
    if (next === null ? value === null : value !== null
        && compareExactTemporalValues(next.start, value.start) === 0 && compareExactTemporalValues(next.end, value.end) === 0) {
      setDraft(undefined);
      return;
    }
    const submission = { ...edit, error: undefined, preview: next };
    setDraft(submission);
    const settle = () => { if (draft.current === submission) setDraft(undefined); };
    void Promise.resolve(onEdit(next)).then(settle, settle);
  }
  return {
    onBlur(event: FocusEvent<HTMLElement>) {
      if (event.target.closest("[data-exact-time-edge]") === null) return;
      const next = event.relatedTarget;
      if (!(next instanceof Element) || next.closest("[data-exact-time-edge]") === null || !event.currentTarget.contains(next)) finish();
    },
    error: current?.error,
    errorId,
    input(edge: "start" | "end", label: string) {
      return <ExactTimeInput label={label} value={preview?.[edge] ?? null}
        text={current?.preview === undefined ? current?.[edge] : undefined}
        places={places} disabled={disabled || current?.preview !== undefined}
        errorId={current?.error === undefined ? undefined : errorId}
        onCancel={() => setDraft(undefined)}
        onCommit={text => {
          const previous = draft.current?.base === base ? draft.current : undefined;
          setDraft({ ...previous, base, [edge]: text, error: undefined });
        }}/>;
    },
  };
}

export function ExactTimeRangeField({ label, value, disabled, onEdit }: {
  readonly label: string;
  readonly value: NleInspectorTimeRange | null;
  readonly disabled: boolean;
  readonly onEdit: (value: NleInspectorTimeRange | null) => void | Promise<void>;
}) {
  const range = useExactTimeRange(value, disabled, onEdit);
  return <Row label={label}>
    <div className="nle-field-pair" role="group" aria-label={label} onBlur={range.onBlur}>
      <div data-exact-time-edge="">{range.input("start", `${label} 开始`)}</div>
      <div data-exact-time-edge="">{range.input("end", `${label} 结束`)}</div>
    </div>
    {range.error !== undefined && <span id={range.errorId} className="nle-exact-time-error" role="alert">{range.error}</span>}
  </Row>;
}
