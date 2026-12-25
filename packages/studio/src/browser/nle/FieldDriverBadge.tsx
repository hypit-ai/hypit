import { Popover } from "@base-ui/react/popover";
import {
  compileNleAnimatedTrack,
  evaluateCompiledNleAnimatedTrack,
  formatNlePathString,
  type CompiledNleAnimatedTrack,
  type NleAnimatedPath,
  type NleAnimatedValue,
  type NleValueChannel,
} from "@hypit/nle";
import type {
  NleInspectorAnimateTarget,
  NleInspectorFieldDisplayTransform,
  NleInspectorFieldDriver,
  NleInspectorSlider,
} from "@hypit/nle/surface";
import {
  addRational,
  compareRational,
  decimalToRational,
  exactTemporalFrameIndex,
  parseExactRationalWire,
  rational,
  subtractRational,
  type Rational,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import { Crosshair, Diamond, Link2, Trash2, Unlink2 } from "lucide-react";
import { createContext, useContext, useMemo, useState, useSyncExternalStore } from "react";
import { NumberField, RangeField } from "./controls.js";
import { useNleT } from "./i18n.js";
import { formatWithUnit, inspectorNumberFormat } from "./number-format.js";
import type { PlayheadClock } from "./playhead-clock.js";
import { frameToRationalSeconds, timecode } from "./timecode.js";

export type FieldDriverContextValue = {
  readonly playheadClock: PlayheadClock;
  readonly fps: number;
  readonly frameRate?: TemporalRate;
  readonly compositionDurationSeconds: number;
  readonly values?: readonly NleValueChannel[];
  readonly onSeekFrame: (frame: number) => void;
  readonly onRemoveAnimation: (target: NleInspectorAnimateTarget, property: string) => void | Promise<void>;
};

export const FieldDriverContext = createContext<FieldDriverContextValue | undefined>(undefined);

const noopSubscribe = () => () => {};
const readZero = () => 0;
const MIN_AUDIO_GAIN_DB = -60;
const MAX_AUDIO_GAIN_DB = 12;

function toExactSeconds(seconds: number) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 1;
  return { ticks: String(Math.max(1, Math.round(safe * 1_000_000))), timeBase: { numerator: 1, denominator: 1_000_000 } };
}

function linearGainToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0) return MIN_AUDIO_GAIN_DB;
  const db = 20 * Math.log10(gain);
  if (db <= MIN_AUDIO_GAIN_DB) return MIN_AUDIO_GAIN_DB;
  return Math.min(MAX_AUDIO_GAIN_DB, Math.round(db * 10) / 10);
}

function transformRawScalar(raw: unknown, display: NleInspectorFieldDisplayTransform | undefined): number | string | boolean | undefined {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return undefined;
    switch (display) {
      case "percent": return Math.round(raw * 10000) / 100;
      case "audio-db": return linearGainToDb(raw);
      case "audio-pan": return Math.max(-100, Math.min(100, Math.round(raw * 100)));
      default: return raw;
    }
  }
  if (typeof raw === "string" || typeof raw === "boolean") return raw;
  if (raw !== null && typeof raw === "object" && "points" in raw) {
    return formatNlePathString(raw as NleAnimatedPath);
  }
  return undefined;
}

function extractDriverDisplayValue(
  raw: NleAnimatedValue,
  driver: Pick<NleInspectorFieldDriver, "compound" | "display">,
): number | string | boolean | undefined {
  const selected = driver.compound !== undefined && Array.isArray(raw) ? raw[driver.compound.index] : raw;
  return transformRawScalar(selected, driver.display);
}

function compileDriverTrack(
  driver: NleInspectorFieldDriver,
  values?: readonly NleValueChannel[],
  compositionDurationSeconds?: number,
): CompiledNleAnimatedTrack | undefined {
  if (driver.kind === "project-space") return undefined;
  try {
    const itemDur = toExactSeconds(driver.durationSeconds ?? compositionDurationSeconds ?? 1);
    const compDur = toExactSeconds(compositionDurationSeconds ?? driver.durationSeconds ?? 1);
    const valMap = values !== undefined && values.length > 0
      ? new Map(values.map(entry => [entry.id, entry.track] as const))
      : undefined;
    const animContext = valMap === undefined
      ? { compDuration: compDur }
      : { resolveVal: (id: string) => valMap.get(id), compDuration: compDur };
    return compileNleAnimatedTrack(driver.track, itemDur, 0, animContext);
  } catch {
    return undefined;
  }
}

function evaluateCompiledDriver(
  driver: NleInspectorFieldDriver,
  compiled: CompiledNleAnimatedTrack,
  compTimeRat: Rational,
): number | string | boolean | undefined {
  try {
    const zero = rational(0n);
    let sampleRat: Rational;
    if (compiled.control === "comp" || driver.clock === "comp") {
      sampleRat = compareRational(compTimeRat, zero) < 0 ? zero : compTimeRat;
    } else {
      const startRat = decimalToRational(driver.startSeconds ?? 0);
      const durRat = decimalToRational(driver.durationSeconds ?? 0);
      const localRat = subtractRational(compTimeRat, startRat);
      sampleRat = compareRational(localRat, zero) < 0
        ? zero
        : compareRational(localRat, durRat) > 0 ? durRat : localRat;
    }
    const raw = evaluateCompiledNleAnimatedTrack(compiled, sampleRat);
    return extractDriverDisplayValue(raw, driver);
  } catch {
    return undefined;
  }
}

export function evaluateFieldDriverValue(
  driver: NleInspectorFieldDriver,
  compTimeSeconds: number,
  values?: readonly NleValueChannel[],
  compositionDurationSeconds?: number,
): number | string | boolean | undefined {
  const compiled = compileDriverTrack(driver, values, compositionDurationSeconds);
  if (compiled === undefined) return undefined;
  return evaluateCompiledDriver(driver, compiled, decimalToRational(compTimeSeconds));
}

export function useDrivenValue<T extends number | string | boolean>(
  driver: NleInspectorFieldDriver | undefined,
  fallback: T,
): T {
  const ctx = useContext(FieldDriverContext);
  const compiled = useMemo(
    () => (driver === undefined || driver.kind === "project-space"
      ? undefined
      : compileDriverTrack(driver, ctx?.values, ctx?.compositionDurationSeconds)),
    [driver, ctx?.values, ctx?.compositionDurationSeconds],
  );
  const active = driver !== undefined && compiled !== undefined && ctx !== undefined;
  const frame = useSyncExternalStore(
    active ? ctx.playheadClock.subscribe : noopSubscribe,
    active ? ctx.playheadClock.read : readZero,
  );
  if (!active) return fallback;
  const compTimeRat = ctx.frameRate !== undefined
    ? frameToRationalSeconds(frame, ctx.frameRate)
    : decimalToRational(ctx.fps > 0 ? Math.floor(frame) / ctx.fps : 0);
  const evaluated = evaluateCompiledDriver(driver, compiled, compTimeRat);
  return (typeof evaluated === typeof fallback ? evaluated : fallback) as T;
}

function formatDisplayScalar(value: number | string | boolean | undefined, unit?: string): string {
  if (value === undefined) return "—";
  if (typeof value === "number") {
    const formatted = inspectorNumberFormat().display(value, 1);
    return formatWithUnit(formatted, unit);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  return value.length > 20 ? `${value.slice(0, 17)}…` : value;
}

function DriverIcon({ kind }: { readonly kind: NleInspectorFieldDriver["kind"] }) {
  switch (kind) {
    case "keyframes": return <Diamond size={8} fill="currentColor" strokeWidth={0} aria-hidden="true"/>;
    case "val": return <Link2 size={11} strokeWidth={1.85} aria-hidden="true"/>;
    case "project-space": return <Crosshair size={11} strokeWidth={1.85} aria-hidden="true"/>;
  }
}

function DriverMenuBody({
  driver,
  unit,
  disabled,
  onClose,
}: {
  readonly driver: NleInspectorFieldDriver;
  readonly unit?: string | undefined;
  readonly disabled: boolean;
  readonly onClose: () => void;
}) {
  const t = useNleT();
  const ctx = useContext(FieldDriverContext);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string>();
  const compiled = useMemo(
    () => (driver.kind === "keyframes"
      ? compileDriverTrack(driver, ctx?.values, ctx?.compositionDurationSeconds)
      : undefined),
    [driver, ctx?.values, ctx?.compositionDurationSeconds],
  );
  const frame = useSyncExternalStore(
    driver.kind === "keyframes" && ctx !== undefined ? ctx.playheadClock.subscribe : noopSubscribe,
    driver.kind === "keyframes" && ctx !== undefined ? ctx.playheadClock.read : readZero,
  );
  const fps = ctx?.fps ?? 30;
  const rate: TemporalRate = ctx?.frameRate ?? { numerator: Math.max(1, Math.round(fps * 1000)), denominator: 1000 };
  const originRat = compiled?.control === "comp" || driver.clock === "comp"
    ? rational(0n)
    : decimalToRational(driver.startSeconds ?? 0);
  const currentFrame = Math.floor(frame);
  const keyframeRows = driver.kind === "keyframes" && compiled !== undefined
    ? compiled.keyframes.map((kf, index) => {
        const absRat = addRational(originRat, parseExactRationalWire(kf.t));
        const clampedRat = compareRational(absRat, rational(0n)) < 0 ? rational(0n) : absRat;
        const targetFrame = Math.max(0, exactTemporalFrameIndex(clampedRat, rate, "ceil"));
        const value = extractDriverDisplayValue(kf.v, driver);
        return { index, targetFrame, tc: timecode(targetFrame, rate), value: formatDisplayScalar(value, unit) };
      })
    : undefined;

  const sourceLabel = driver.kind === "val"
    ? (driver.valName ?? ("ref" in driver.track ? driver.track.ref : ""))
    : driver.kind === "project-space"
      ? (driver.targetLabel ?? driver.spaceName ?? ("projectSpace" in driver.track ? driver.track.projectSpace : ""))
      : undefined;

  const canRemove = !disabled && !removing && driver.target !== undefined && ctx !== undefined;
  const handleRemove = async () => {
    if (!canRemove || driver.target === undefined || ctx === undefined) return;
    setRemoving(true);
    setError(undefined);
    try {
      await ctx.onRemoveAnimation(driver.target, driver.property);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRemoving(false);
    }
  };

  return <>
    {keyframeRows !== undefined && keyframeRows.length > 0 && (
      <div className="nle-driver-keyframes" role="group" aria-label={t("driver.keyframesList")}>
        {keyframeRows.map(row => {
          const active = row.targetFrame === currentFrame;
          return (
            <button
              type="button"
              key={row.index}
              className="dropdown-item nle-driver-kf-row"
              aria-current={active || undefined}
              title={t("driver.seekToKeyframe", { timecode: row.tc })}
              onClick={() => ctx?.onSeekFrame(row.targetFrame)}
            >
              <span className="nle-driver-kf-dot" aria-hidden="true"/>
              <span className="nle-driver-kf-tc">{row.tc}</span>
              <span className="nle-driver-kf-val">{row.value}</span>
            </button>
          );
        })}
      </div>
    )}

    {sourceLabel !== undefined && sourceLabel.length > 0 && (
      <div className="dropdown-group-label nle-driver-source" title={sourceLabel}>
        {driver.kind === "val"
          ? t("driver.tooltip.val", { name: sourceLabel })
          : t("driver.tooltip.projectSpace", { space: sourceLabel })}
      </div>
    )}

    {error !== undefined && <p className="nle-parameter-source-error" role="alert">{error}</p>}

    {driver.target !== undefined && (
      <>
        {((keyframeRows !== undefined && keyframeRows.length > 0) || (sourceLabel !== undefined && sourceLabel.length > 0)) && (
          <div className="dropdown-separator"/>
        )}
        <button
          type="button"
          className="dropdown-item nle-driver-remove"
          disabled={!canRemove}
          onClick={() => void handleRemove()}
        >
          {driver.kind === "keyframes"
            ? <Trash2 size={13} aria-hidden="true"/>
            : <Unlink2 size={13} aria-hidden="true"/>}
          <span>{driver.kind === "keyframes" ? t("driver.clearAnimation") : t("driver.unbind")}</span>
        </button>
      </>
    )}
  </>;
}

export function FieldDriverBadge({
  driver,
  label,
  unit,
  disabled,
  inline = false,
}: {
  readonly driver: NleInspectorFieldDriver;
  readonly label: string;
  readonly unit?: string | undefined;
  readonly disabled: boolean;
  readonly inline?: boolean;
}) {
  const t = useNleT();
  const [open, setOpen] = useState(false);
  const tooltip = driver.kind === "keyframes"
    ? t("driver.tooltip.keyframes", {
        count: "keyframes" in driver.track ? driver.track.keyframes.length : 0,
      })
    : driver.kind === "val"
      ? t("driver.tooltip.val", { name: driver.valName ?? ("ref" in driver.track ? driver.track.ref : "") })
      : t("driver.tooltip.projectSpace", { space: driver.targetLabel ?? driver.spaceName ?? ("projectSpace" in driver.track ? driver.track.projectSpace : "") });

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        className="nle-driver-trigger"
        data-driver-kind={driver.kind}
        data-inline={inline || undefined}
        title={tooltip}
        aria-label={`${label}: ${tooltip}`}
      >
        <DriverIcon kind={driver.kind}/>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="dropdown-positioner" align="end" sideOffset={6} collisionPadding={12}>
          <Popover.Popup className="dropdown-content dropdown-menu nle-driver-menu" aria-label={label} data-dropdown-content="">
            {open && <DriverMenuBody driver={driver} unit={unit} disabled={disabled} onClose={() => setOpen(false)}/>}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function DrivenNumberField({
  driver,
  label,
  value,
  min,
  max,
  step,
  whole,
  unit,
  prefix,
  disabled,
  commitEqualInput,
  onPreview,
  onCommit,
}: {
  readonly driver?: NleInspectorFieldDriver | undefined;
  readonly label: string;
  readonly value: number;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly whole?: boolean;
  readonly unit?: string | undefined;
  readonly prefix?: string;
  readonly disabled: boolean;
  readonly commitEqualInput?: boolean | undefined;
  readonly onPreview?: ((value: number | undefined) => void) | undefined;
  readonly onCommit?: ((value: number, source: "input" | "step") => void) | undefined;
}) {
  const liveValue = useDrivenValue(driver, value);
  return (
    <NumberField
      label={label}
      value={liveValue}
      {...(min === undefined ? {} : { min })}
      {...(max === undefined ? {} : { max })}
      {...(step === undefined ? {} : { step })}
      {...(whole === undefined ? {} : { whole })}
      unit={unit}
      {...(prefix === undefined ? {} : { prefix })}
      disabled={disabled}
      commitEqualInput={commitEqualInput}
      suffix={driver === undefined ? undefined : <FieldDriverBadge driver={driver} label={label} unit={unit} disabled={disabled}/>}
      {...(driver === undefined && onPreview !== undefined ? { onPreview } : {})}
      onCommit={driver === undefined ? onCommit : undefined}
    />
  );
}

export function DrivenRangeField({
  driver,
  label,
  valueLabel,
  value,
  range,
  step,
  whole,
  unit,
  slider,
  logarithmic,
  disabled,
  commitEqualInput,
  onPreview,
  onCommit,
}: {
  readonly driver?: NleInspectorFieldDriver | undefined;
  readonly label: string;
  readonly valueLabel?: string;
  readonly value: number;
  readonly range: { readonly minimum: number; readonly maximum: number } | undefined;
  readonly step?: number;
  readonly whole?: boolean;
  readonly unit?: string | undefined;
  readonly slider?: NleInspectorSlider;
  readonly logarithmic?: boolean;
  readonly disabled: boolean;
  readonly commitEqualInput?: boolean | undefined;
  readonly onPreview?: (value: number | undefined) => void;
  readonly onCommit?: ((value: number) => void | Promise<void>) | undefined;
}) {
  const liveValue = useDrivenValue(driver, value);
  return (
    <RangeField
      label={label}
      {...(valueLabel === undefined ? {} : { valueLabel })}
      value={liveValue}
      range={range}
      {...(step === undefined ? {} : { step })}
      {...(whole === undefined ? {} : { whole })}
      unit={unit}
      {...(slider === undefined ? {} : { slider })}
      {...(logarithmic === undefined ? {} : { logarithmic })}
      disabled={disabled}
      commitEqualInput={commitEqualInput}
      suffix={driver === undefined ? undefined : <FieldDriverBadge driver={driver} label={label} unit={unit} disabled={disabled}/>}
      {...(driver === undefined && onPreview !== undefined ? { onPreview } : {})}
      onCommit={driver === undefined ? onCommit : undefined}
    />
  );
}
