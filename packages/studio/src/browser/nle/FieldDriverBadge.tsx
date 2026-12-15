import { Popover } from "@base-ui/react/popover";
import {
  compileNleAnimatedTrack,
  evaluateCompiledNleAnimatedTrack,
  formatNlePathString,
  type CompiledNleAnimatedTrack,
  type NleAnimatedPath,
  type NleAnimatedValue,
  type NleAnimationLoop,
  type NleValueChannel,
} from "@hypit/nle";
import type {
  NleInspectorAnimateTarget,
  NleInspectorFieldDisplayTransform,
  NleInspectorFieldDriver,
  NleInspectorSlider,
} from "@hypit/nle/surface";
import { ArrowLeftRight, Crosshair, Diamond, Trash2 } from "lucide-react";
import { createContext, useContext, useMemo, useState, useSyncExternalStore } from "react";
import { NumberField, RangeField } from "./controls.js";
import { useNleT, type NleMessageKey } from "./i18n.js";
import { inspectorNumberFormat } from "./number-format.js";
import type { PlayheadClock } from "./playhead-clock.js";
import { timecode } from "./timecode.js";

export type FieldDriverContextValue = {
  readonly playheadClock: PlayheadClock;
  readonly fps: number;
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

export function evaluateFieldDriverValue(
  driver: NleInspectorFieldDriver,
  compTimeSeconds: number,
  values?: readonly NleValueChannel[],
  compositionDurationSeconds?: number,
): number | string | boolean | undefined {
  const compiled = compileDriverTrack(driver, values, compositionDurationSeconds);
  if (compiled === undefined) return undefined;
  return evaluateCompiledDriver(driver, compiled, compTimeSeconds);
}

function evaluateCompiledDriver(
  driver: NleInspectorFieldDriver,
  compiled: CompiledNleAnimatedTrack,
  compTimeSeconds: number,
): number | string | boolean | undefined {
  try {
    const sampleTime = compiled.control === "comp" || driver.clock === "comp"
      ? Math.max(0, compTimeSeconds)
      : Math.max(0, Math.min(driver.durationSeconds ?? 0, compTimeSeconds - (driver.startSeconds ?? 0)));
    const raw = evaluateCompiledNleAnimatedTrack(compiled, sampleTime);
    return extractDriverDisplayValue(raw, driver);
  } catch {
    return undefined;
  }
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
  const compTimeSeconds = ctx.fps > 0 ? frame / ctx.fps : 0;
  const evaluated = evaluateCompiledDriver(driver, compiled, compTimeSeconds);
  return (typeof evaluated === typeof fallback ? evaluated : fallback) as T;
}

function formatDisplayScalar(value: number | string | boolean | undefined, unit?: string): string {
  if (value === undefined) return "—";
  if (typeof value === "number") {
    const formatted = inspectorNumberFormat().display(value, 2);
    return unit === undefined ? formatted : `${formatted}${unit}`;
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  return value.length > 24 ? `${value.slice(0, 21)}…` : value;
}

function loopLabelKey(loop: NleAnimationLoop): NleMessageKey {
  switch (loop) {
    case "cycle": return "driver.loop.cycle";
    case "pingpong": return "driver.loop.pingpong";
    case "offset": return "driver.loop.offset";
    case "continue": return "driver.loop.continue";
  }
}

function DriverIcon({ kind }: { readonly kind: NleInspectorFieldDriver["kind"] }) {
  switch (kind) {
    case "keyframes": return <Diamond size={11} strokeWidth={2.2} aria-hidden="true"/>;
    case "val": return <ArrowLeftRight size={11} strokeWidth={2.2} aria-hidden="true"/>;
    case "project-space": return <Crosshair size={11} strokeWidth={2.2} aria-hidden="true"/>;
  }
}

function DriverPopupBody({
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
    () => (driver.kind === "project-space"
      ? undefined
      : compileDriverTrack(driver, ctx?.values, ctx?.compositionDurationSeconds)),
    [driver, ctx?.values, ctx?.compositionDurationSeconds],
  );
  const frame = useSyncExternalStore(
    ctx !== undefined ? ctx.playheadClock.subscribe : noopSubscribe,
    ctx !== undefined ? ctx.playheadClock.read : readZero,
  );
  const fps = ctx?.fps ?? 30;
  const compTimeSeconds = fps > 0 ? frame / fps : 0;
  const liveValue = compiled === undefined ? undefined : evaluateCompiledDriver(driver, compiled, compTimeSeconds);

  const rawKeyframes = "keyframes" in driver.track ? driver.track.keyframes : undefined;
  const endAnchoredTimes = useMemo(() => {
    if (rawKeyframes === undefined) return undefined;
    const durSec = driver.durationSeconds ?? ctx?.compositionDurationSeconds ?? 0;
    const times: number[] = [];
    for (const kf of rawKeyframes) {
      if ("edge" in kf && kf.edge === "end") {
        const atSec = Number(BigInt(kf.at.ticks)) * kf.at.timeBase.numerator / kf.at.timeBase.denominator;
        times.push(Math.max(0, durSec + atSec));
      }
    }
    return times.length > 0 ? times : undefined;
  }, [rawKeyframes, driver.durationSeconds, ctx?.compositionDurationSeconds]);

  const originSeconds = compiled?.control === "comp" || driver.clock === "comp" ? 0 : (driver.startSeconds ?? 0);
  const currentFrame = Math.floor(frame);
  const keyframeRows = driver.kind === "keyframes" && compiled !== undefined
    ? compiled.keyframes.map((kf, index) => {
        const absSeconds = Math.max(0, originSeconds + kf.t);
        const targetFrame = Math.max(0, Math.round(absSeconds * fps));
        const value = extractDriverDisplayValue(kf.v, driver);
        const roving = kf.rv === true;
        const edgeEnd = !roving && endAnchoredTimes !== undefined
          && endAnchoredTimes.some(time => Math.abs(time - kf.t) <= 1e-4);
        return { index, targetFrame, tc: timecode(targetFrame, fps), value: formatDisplayScalar(value, unit), roving, edgeEnd };
      })
    : undefined;

  const valMapping = "ref" in driver.track ? driver.track : undefined;
  const valChannel = valMapping !== undefined
    ? ctx?.values?.find(entry => entry.id === valMapping.ref)
    : undefined;
  const trackLoop = "loop" in driver.track
    ? driver.track.loop
    : valChannel !== undefined && "loop" in valChannel.track
      ? valChannel.track.loop
      : undefined;
  const autoOrient = "autoOrient" in driver.track && (driver.track as { readonly autoOrient?: boolean }).autoOrient === true;
  const projectSpec = "projectSpace" in driver.track ? driver.track : undefined;
  const projectTargetKind = driver.targetKind
    ?? (projectSpec?.projectRig !== undefined ? "rig" : projectSpec?.projectTarget !== undefined ? "item" : undefined);

  const kindTitle = driver.kind === "keyframes"
    ? t("driver.kind.keyframes")
    : driver.kind === "val"
      ? t("driver.kind.val")
      : t("driver.kind.projectSpace");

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
    <div className="nle-driver-header">
      <span className="nle-driver-kind">
        <DriverIcon kind={driver.kind}/>
        <span>{kindTitle}</span>
      </span>
      <code className="nle-driver-prop">{driver.property}</code>
    </div>
    {(driver.compound !== undefined || trackLoop !== undefined || autoOrient) && (
      <div className="nle-driver-tags">
        {driver.compound !== undefined && (
          <span className="nle-driver-tag">{t("driver.compound", { property: driver.property })}</span>
        )}
        {trackLoop !== undefined && (
          <span className="nle-driver-tag">{t(loopLabelKey(trackLoop))}</span>
        )}
        {autoOrient && (
          <span className="nle-driver-tag">{t("driver.autoOrient")}</span>
        )}
      </div>
    )}

    {keyframeRows !== undefined && (
      <div className="nle-picker-scroll nle-driver-keyframes" role="group" aria-label={t("driver.keyframesList")}>
        {keyframeRows.map(row => {
          const active = row.targetFrame === currentFrame;
          return (
            <button
              type="button"
              key={row.index}
              className="nle-picker-choice nle-driver-kf-row"
              aria-current={active || undefined}
              title={t("driver.seekToKeyframe", { timecode: row.tc })}
              onClick={() => ctx?.onSeekFrame(row.targetFrame)}
            >
              <span className="nle-driver-kf-left">
                <span className="nle-driver-kf-tc">{row.tc}</span>
                {row.roving && <span className="nle-driver-kf-tag">{t("driver.roving")}</span>}
                {row.edgeEnd && <span className="nle-driver-kf-tag">{t("driver.edgeEnd")}</span>}
              </span>
              <span className="nle-driver-kf-val">{row.value}</span>
            </button>
          );
        })}
      </div>
    )}

    {valMapping !== undefined && (
      <div className="nle-driver-meta">
        <div className="nle-driver-meta-row">
          <span>{t("driver.valChannel")}</span>
          <strong>{driver.valName ?? valMapping.ref}</strong>
        </div>
        {valMapping.component !== undefined && (
          <div className="nle-driver-meta-row">
            <span>{t("driver.component")}</span>
            <code>.{valMapping.component}</code>
          </div>
        )}
        {valMapping.scale !== undefined && (
          <div className="nle-driver-meta-row">
            <span>{t("driver.scale")}</span>
            <code>{Array.isArray(valMapping.scale) ? valMapping.scale.join(", ") : String(valMapping.scale)}</code>
          </div>
        )}
        {valMapping.offset !== undefined && (
          <div className="nle-driver-meta-row">
            <span>{t("driver.offset")}</span>
            <code>{Array.isArray(valMapping.offset) ? valMapping.offset.join(", ") : String(valMapping.offset)}</code>
          </div>
        )}
        {(valMapping.min !== undefined || valMapping.max !== undefined) && (
          <div className="nle-driver-meta-row">
            <span>{t("driver.clamp")}</span>
            <code>{valMapping.min ?? "−∞"} .. {valMapping.max ?? "+∞"}</code>
          </div>
        )}
        <div className="nle-driver-meta-row">
          <span>{t("driver.liveValue")}</span>
          <code>{formatDisplayScalar(liveValue, unit)}</code>
        </div>
      </div>
    )}

    {projectSpec !== undefined && (
      <div className="nle-driver-meta">
        <div className="nle-driver-meta-row">
          <span>{t("driver.space")}</span>
          <strong>{driver.spaceName ?? projectSpec.projectSpace}</strong>
        </div>
        {driver.targetLabel !== undefined && (
          <div className="nle-driver-meta-row">
            <span>{projectTargetKind === "rig" ? t("driver.targetRig") : projectTargetKind === "item" ? t("driver.targetItem") : t("driver.target")}</span>
            <strong>{driver.targetLabel}</strong>
          </div>
        )}
        {projectSpec.projectPoint !== undefined && (
          <div className="nle-driver-meta-row">
            <span>{t("driver.point")}</span>
            <code>[{projectSpec.projectPoint.join(", ")}]</code>
          </div>
        )}
        {projectSpec.component !== undefined && (
          <div className="nle-driver-meta-row">
            <span>{t("driver.component")}</span>
            <code>.{projectSpec.component}</code>
          </div>
        )}
        {projectSpec.scale !== undefined && (
          <div className="nle-driver-meta-row">
            <span>{t("driver.scale")}</span>
            <code>{Array.isArray(projectSpec.scale) ? projectSpec.scale.join(", ") : String(projectSpec.scale)}</code>
          </div>
        )}
        {projectSpec.offset !== undefined && (
          <div className="nle-driver-meta-row">
            <span>{t("driver.offset")}</span>
            <code>{Array.isArray(projectSpec.offset) ? projectSpec.offset.join(", ") : String(projectSpec.offset)}</code>
          </div>
        )}
        {(projectSpec.min !== undefined || projectSpec.max !== undefined) && (
          <div className="nle-driver-meta-row">
            <span>{t("driver.clamp")}</span>
            <code>{projectSpec.min ?? "−∞"} .. {projectSpec.max ?? "+∞"}</code>
          </div>
        )}
      </div>
    )}

    {error !== undefined && <p className="nle-parameter-source-error" role="alert">{error}</p>}

    {driver.target !== undefined && (
      <div className="nle-picker-footer">
        <button
          type="button"
          className="nle-picker-action"
          data-destructive
          disabled={!canRemove}
          onClick={() => void handleRemove()}
        >
          <Trash2 size={13} aria-hidden="true"/>
          <span>{driver.kind === "keyframes" ? t("driver.clearAnimation") : t("driver.unbind")}</span>
        </button>
      </div>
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
      : t("driver.tooltip.projectSpace", { space: driver.spaceName ?? ("projectSpace" in driver.track ? driver.track.projectSpace : "") });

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
          <Popover.Popup className="dropdown-content nle-picker-popup nle-driver-popup" aria-label={label} data-dropdown-content="">
            {open && <DriverPopupBody driver={driver} unit={unit} disabled={disabled} onClose={() => setOpen(false)}/>}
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
