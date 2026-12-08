import type { NleInspectorColorWheel, NleInspectorColorWheelEdit, NleInspectorColorWheels } from "@hypit/nle/surface";
import { RotateCcw } from "lucide-react";
import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { IconButton } from "./common.js";
import { RangeField } from "./controls.js";
import { useNleT } from "./i18n.js";
import { useInspectorGestureSubmissions, type InspectorGestureView } from "./inspector-gestures.js";
import { stepDecimal } from "./number-format.js";
import { blurPointerEditFocus, trackPointerGesture } from "./pointer-gesture.js";

type Offset = Pick<NleInspectorColorWheel, "a" | "b">;
const keyDirections: Readonly<Partial<Record<string, readonly [number, number]>>> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowDown: [0, -1], ArrowUp: [0, 1],
};
const dialCenter = 104;
const dialCenterX = 94;
const lightnessRadius = 92;
const lightnessTravel = 65;

function lightnessPosition(fraction: number, radius: number) {
  const height = fraction * lightnessTravel;
  return { x: dialCenterX + Math.sqrt(radius ** 2 - height ** 2), y: dialCenter - height };
}

function lightnessArc(from: number, to: number, radius = lightnessRadius): string {
  const start = lightnessPosition(from, radius), end = lightnessPosition(to, radius);
  return `M ${start.x} ${start.y} A ${radius} ${radius} 0 0 0 ${end.x} ${end.y}`;
}

const lightnessRail = lightnessArc(-1, 1);
// Give the rail a wider hit area on the outside, clear of the tint disc.
const lightnessHitRail = lightnessArc(-1, 1, 97);

function isAdjusted(wheel: NleInspectorColorWheel): boolean {
  return wheel.a !== 0 || wheel.b !== 0 || wheel.lightness !== 0;
}

function applyWheelEdit(value: NleInspectorColorWheels, edit: NleInspectorColorWheelEdit): NleInspectorColorWheels {
  if (edit.kind === "amount") return { ...value, amount: edit.value };
  return {
    ...value,
    wheels: value.wheels.map(wheel => {
      if (wheel.id !== edit.wheel) return wheel;
      if (edit.kind === "offset") return { ...wheel, a: edit.a, b: edit.b };
      if (edit.kind === "lightness") return { ...wheel, lightness: edit.value };
      return { ...wheel, a: 0, b: 0, lightness: 0 };
    }),
  };
}

// Map the full square of allowed OKLab coordinates onto the disc, preserving the hue direction.
function wheelPosition({ a, b }: Offset, maximum: number) {
  const distance = Math.hypot(a, b);
  const scale = distance === 0 ? 0 : Math.max(Math.abs(a), Math.abs(b)) / (distance * maximum);
  return { x: a * scale, y: b * scale };
}

function offsetAt(x: number, y: number, maximum: number, step: number): Offset {
  const extent = Math.max(Math.abs(x), Math.abs(y));
  const scale = extent === 0 ? 0 : Math.min(1, Math.hypot(x, y)) * maximum / extent;
  const within = (value: number) => Math.max(-maximum, Math.min(maximum, stepDecimal(0, step, Math.round(value / step))));
  return { a: within(x * scale), b: within(y * scale) };
}

export function ColorWheels({ value, onEdit, onPreview, ...view }: InspectorGestureView & {
  readonly value: NleInspectorColorWheels;
  readonly onPreview: (edit: NleInspectorColorWheelEdit | undefined) => void;
  readonly onEdit: (edit: NleInspectorColorWheelEdit) => Promise<number | undefined>;
}) {
  const t = useNleT();
  const [amountPreview, setAmountPreview] = useState<number>();
  const { pending, submit, editable } = useInspectorGestureSubmissions(
    { ...view, disabled: view.disabled || value.editable !== true }, onEdit,
  );
  const display = pending.reduce(applyWheelEdit, value);
  return <div className="nle-color-wheels">
    <RangeField label={t("inspector.wheel.amount")} value={amountPreview ?? display.amount * 100} range={{ minimum: 0, maximum: 100 }}
      unit="%" disabled={!editable} onPreview={amount => { setAmountPreview(amount); onPreview(amount === undefined ? undefined : { kind: "amount", value: amount / 100 }); }} onCommit={amount => {
        setAmountPreview(undefined);
        if (amount / 100 !== display.amount) submit({ kind: "amount", value: amount / 100 });
        else onPreview(undefined);
      }}/>
    <div className="nle-inspector-control-stack">
      {display.wheels.map(wheel =>
        <WheelControl key={wheel.id} wheel={wheel} value={value} editable={editable} editVersion={view.editVersion} submit={submit} onPreview={onPreview}/>)}
    </div>
  </div>;
}

function WheelControl({ wheel, value, editable, editVersion, submit, onPreview }: {
  readonly wheel: NleInspectorColorWheel;
  readonly value: NleInspectorColorWheels;
  readonly onPreview: (edit: NleInspectorColorWheelEdit | undefined) => void;
  readonly editable: boolean;
  readonly editVersion: number;
  readonly submit: (edit: NleInspectorColorWheelEdit) => void;
}) {
  const t = useNleT();
  const [draft, setDraft] = useState<Offset>();
  const cancelGesture = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => () => cancelGesture.current?.(), [editable, editVersion]);
  const offset = draft ?? wheel;
  const maximum = value.offsetMaximum;
  const position = wheelPosition(offset, maximum);
  const preview = (next: Offset | undefined) => { setDraft(next); onPreview(next === undefined ? undefined : { kind: "offset", wheel: wheel.id, ...next }); };
  const save = (next: Offset) => {
    if (next.a !== wheel.a || next.b !== wheel.b) submit({ kind: "offset", wheel: wheel.id, ...next });
    else onPreview(undefined);
  };
  const start = (event: PointerEvent<HTMLButtonElement>) => {
    if (!editable || event.button !== 0 || !event.isPrimary || cancelGesture.current !== undefined) return;
    const disc = event.currentTarget;
    const bounds = disc.getBoundingClientRect();
    const radius = Math.min(bounds.width, bounds.height) / 2;
    if (radius <= 0) return;
    event.preventDefault();
    blurPointerEditFocus(disc);
    const centerX = bounds.left + bounds.width / 2, centerY = bounds.top + bounds.height / 2;
    const handleX = centerX + position.x * radius, handleY = centerY - position.y * radius;
    const grab = Math.hypot(handleX - event.clientX, handleY - event.clientY) <= 12;
    const grabX = grab ? event.clientX - handleX : 0, grabY = grab ? event.clientY - handleY : 0;
    const locate = (point: { clientX: number; clientY: number }) => offsetAt(
      (point.clientX - centerX - grabX) / radius, (centerY + grabY - point.clientY) / radius, maximum, value.offsetStep,
    );
    if (!grab) preview(locate(event));
    cancelGesture.current = trackPointerGesture(disc, event.pointerId, {
      move: next => preview(locate(next)),
      release: next => {
        cancelGesture.current = undefined;
        setDraft(undefined);
        if (!grab || next.clientX !== event.clientX || next.clientY !== event.clientY) save(locate(next));
        else onPreview(undefined);
      },
      cancel: () => { cancelGesture.current = undefined; preview(undefined); },
    });
  };
  return <section className="nle-inspector-control-block" aria-label={wheel.label}>
    <h4 className="nle-inspector-control-title">{wheel.label}</h4>
    <div className="nle-inspector-control-actions">
      <IconButton label={t("inspector.wheel.reset", { label: wheel.label })} disabled={!editable || !isAdjusted(wheel)}
        onClick={() => submit({ kind: "reset", wheel: wheel.id })}><RotateCcw size={14}/></IconButton>
    </div>
    <div className="nle-wheel-surface">
      <div className="nle-wheel-dial">
        <button type="button" className="nle-wheel-disc" disabled={!editable}
          title={t("inspector.wheel.discTitle")}
          aria-label={t("inspector.wheel.discAria", { label: wheel.label, a: offset.a.toFixed(3), b: offset.b.toFixed(3) })}
          onPointerDown={start} onKeyDown={event => {
            const direction = keyDirections[event.key];
            if (!editable || cancelGesture.current || direction === undefined) return;
            event.preventDefault();
            event.stopPropagation();
            const step = value.offsetStep * (event.shiftKey ? 10 : 1);
            const nudge = (amount: number, by: number) => Math.max(-maximum, Math.min(maximum, stepDecimal(amount, step, by)));
            save({ a: nudge(wheel.a, direction[0]), b: nudge(wheel.b, direction[1]) });
          }}>
          <span className="nle-wheel-neutral" aria-hidden="true"/>
          <span className="nle-wheel-thumb" aria-hidden="true" style={{ left: `${50 + 50 * position.x}%`, top: `${50 - 50 * position.y}%` }}/>
        </button>
        <WheelLightness label={wheel.label} lightness={wheel.lightness} maximum={value.lightnessMaximum}
          step={value.lightnessStep} editable={editable} editVersion={editVersion}
          onPreview={value => onPreview(value === undefined ? undefined : { kind: "lightness", wheel: wheel.id, value })}
          onCommit={value => submit({ kind: "lightness", wheel: wheel.id, value })}/>
      </div>
    </div>
  </section>;
}

function WheelLightness({ label, lightness, maximum, step, editable, editVersion, onPreview, onCommit }: {
  readonly label: string;
  readonly lightness: number;
  readonly maximum: number;
  readonly step: number;
  readonly editable: boolean;
  readonly editVersion: number;
  readonly onPreview: (value: number | undefined) => void;
  readonly onCommit: (value: number) => void;
}) {
  const t = useNleT();
  const [draft, setDraft] = useState<number>();
  const cancelGesture = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => () => cancelGesture.current?.(), [editable, editVersion]);

  const current = draft ?? lightness;
  const fraction = current / maximum;
  const thumb = lightnessPosition(fraction, lightnessRadius);
  const thumbAngle = -Math.asin(fraction * lightnessTravel / lightnessRadius) * 180 / Math.PI;
  const clamp = (value: number) => Math.max(-maximum, Math.min(maximum, value));
  const preview = (value: number | undefined) => { setDraft(value); onPreview(value); };
  const save = (value: number) => { if (value !== lightness) onCommit(value); else onPreview(undefined); };
  const start = (event: PointerEvent<SVGSVGElement>) => {
    if (!editable || event.button !== 0 || !event.isPrimary || cancelGesture.current !== undefined) return;
    const rail = event.currentTarget;
    const bounds = rail.getBoundingClientRect();
    const scale = bounds.height / (2 * dialCenter);
    if (scale <= 0) return;
    event.preventDefault();
    blurPointerEditFocus(rail);
    const x = (event.clientX - bounds.left) / scale, y = (event.clientY - bounds.top) / scale;
    const grab = Math.abs(x - thumb.x) <= 14 && Math.abs(y - thumb.y) <= 10;
    const grabY = grab ? y - thumb.y : 0;
    const locate = ({ clientY }: { clientY: number }) => {
      const vertical = dialCenter + grabY - (clientY - bounds.top) / scale;
      if (Math.abs(vertical) >= lightnessTravel) return Math.sign(vertical) * maximum;
      if (Math.abs(vertical) * scale <= 2) return 0;
      const next = vertical / lightnessTravel * maximum;
      return clamp(stepDecimal(0, step, Math.round(next / step)));
    };
    if (!grab) preview(locate(event));
    cancelGesture.current = trackPointerGesture(rail, event.pointerId, {
      move: next => preview(locate(next)),
      release: next => {
        cancelGesture.current = undefined;
        setDraft(undefined);
        if (!grab || next.clientY !== event.clientY) save(locate(next));
        else onPreview(undefined);
      },
      cancel: () => { cancelGesture.current = undefined; preview(undefined); },
    });
  };
  const reading = Number((current * 100).toFixed(4));
  const readout = t("inspector.wheel.lightness", { value: `${reading > 0 ? "+" : ""}${reading}` });

  return <svg className="nle-wheel-lightness" viewBox="0 0 208 208" role="slider"
    tabIndex={editable ? 0 : undefined} aria-disabled={!editable} aria-orientation="vertical"
    aria-label={t("inspector.wheel.lightnessAria", { label })} aria-valuemin={-maximum * 100} aria-valuemax={maximum * 100} aria-valuenow={reading}
    onPointerDown={start} onKeyDown={event => {
      if (!editable || cancelGesture.current) return;
      const direction = keyDirections[event.key];
      if (direction === undefined && event.key !== "Home" && event.key !== "End") return;
      event.preventDefault();
      event.stopPropagation();
      const next = direction === undefined ? (event.key === "Home" ? -maximum : maximum)
        : stepDecimal(current, step, (direction[0] + direction[1]) * (event.shiftKey ? 10 : 1));
      save(clamp(next));
    }}>
    <path className="nle-wheel-lightness-hit" d={lightnessHitRail}/>
    <path className="nle-wheel-lightness-rail" d={lightnessRail}/>
    {fraction !== 0 && <path className="nle-wheel-lightness-fill" d={lightnessArc(Math.min(0, fraction), Math.max(0, fraction))}/>}
    <path className="nle-wheel-lightness-zero" d="M 195 104 h 5"/>
    <g transform={`translate(${thumb.x} ${thumb.y}) rotate(${thumbAngle})`}>
      <rect className="nle-wheel-lightness-thumb" x="-5" y="-8" width="10" height="16" rx="4"/>
    </g>
    <text className="nle-wheel-lightness-readout" x={dialCenterX} y="201" textAnchor="middle" aria-hidden="true">{readout}</text>
  </svg>;
}
