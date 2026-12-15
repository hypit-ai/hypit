import { compileNleAnimatedTrack, evaluateCompiledNleAnimatedTrack, type NleAnimatedValue, type NleAnimationLoop, type NleCanvas, type NlePictureColorSpace } from "@hypit/nle";
import type { NleStudioValueChannelProjection } from "@hypit/nle/session/protocol";
import type { TemporalRate } from "@hypit/temporal/algebra";
import { ArrowLeftRight, Link2, Trash2, Unlink2 } from "lucide-react";
import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { IconButton } from "./common.js";
import {
  CANVAS_ASPECT_PRESETS,
  CANVAS_MAX_SIDE,
  CANVAS_MIN_SIDE,
  CANVAS_RESOLUTION_TIERS,
  canvasForAspectPreset,
  canvasForResolutionTier,
  clampEvenCanvasSide,
  formatCanvasPixels,
  formatCanvasRatioLabel,
  matchCanvasAspectPreset,
  matchCanvasResolutionTier,
  swapCanvasOrientation,
} from "./canvas-presets.js";
import { NumberField, Row, Section, SelectField, TextField } from "./controls.js";
import { FieldDriverContext } from "./FieldDriverBadge.js";
import { FrameRateField } from "./FrameRateField.js";
import { useNleT, type NleMessageKey } from "./i18n.js";
import { inspectorNumberFormat } from "./number-format.js";
import { timecode } from "./timecode.js";

export function CanvasSizeFields({
  canvas,
  disabled,
  onCommit,
}: {
  readonly canvas: NleCanvas;
  readonly disabled: boolean;
  readonly onCommit: (canvas: NleCanvas) => Promise<void> | void | undefined;
}) {
  const t = useNleT();
  const [draft, setDraft] = useState(canvas);
  const [lockAspect, setLockAspect] = useState(false);
  const latest = useRef(canvas);
  const ratioAnchor = useRef(canvas.height > 0 ? canvas.width / canvas.height : 16 / 9);
  const group = useRef<HTMLDivElement>(null);
  const submitting = useRef(false);

  useEffect(() => {
    latest.current = canvas;
    setDraft(canvas);
    if (canvas.height > 0) ratioAnchor.current = canvas.width / canvas.height;
  }, [canvas.width, canvas.height]);

  const writeDraft = (next: NleCanvas) => {
    latest.current = next;
    setDraft(next);
  };

  const commit = (next: NleCanvas) => {
    writeDraft(next);
    if (next.height > 0) ratioAnchor.current = next.width / next.height;
    if (disabled || submitting.current || (next.width === canvas.width && next.height === canvas.height)) return;
    submitting.current = true;
    void Promise.resolve(onCommit(next)).finally(() => { submitting.current = false; });
  };

  const submitDraft = () => commit(latest.current);

  const editSide = (side: keyof NleCanvas, rawValue: number, source: "input" | "step") => {
    const value = Math.max(CANVAS_MIN_SIDE, Math.min(CANVAS_MAX_SIDE, Math.round(rawValue)));
    const current = latest.current;
    let next: NleCanvas;
    if (lockAspect) {
      const ratio = ratioAnchor.current > 0 ? ratioAnchor.current : (current.height > 0 ? current.width / current.height : 16 / 9);
      next = side === "width"
        ? { width: value, height: clampEvenCanvasSide(value / ratio) }
        : { width: clampEvenCanvasSide(value * ratio), height: value };
    } else {
      next = { ...current, [side]: value };
    }
    writeDraft(next);
    if (source === "step" && !group.current?.contains(document.activeElement)) {
      commit(next);
    }
  };

  const matchedAspect = matchCanvasAspectPreset(draft);
  const aspectValue = matchedAspect?.id ?? "custom";
  const matchedTier = matchCanvasResolutionTier(draft);
  const tierValue = matchedTier?.id ?? "custom";
  const currentShortEdge = Math.min(draft.width, draft.height);

  const aspectOptions = [
    ...CANVAS_ASPECT_PRESETS.map(preset => {
      const target = canvasForAspectPreset(preset, currentShortEdge);
      return {
        value: preset.id,
        label: preset.label,
        hint: formatCanvasPixels(target),
      };
    }),
    ...(matchedAspect === undefined
      ? [{ value: "custom", label: `${t("settings.custom")} (${formatCanvasRatioLabel(draft)})`, hint: formatCanvasPixels(draft), disabled: true }]
      : []),
  ];

  const tierOptions = [
    ...CANVAS_RESOLUTION_TIERS.map(tier => {
      const target = canvasForResolutionTier(draft, tier.shortEdge);
      return {
        value: tier.id,
        label: tier.label,
        hint: formatCanvasPixels(target),
      };
    }),
    ...(matchedTier === undefined
      ? [{ value: "custom", label: t("settings.custom"), hint: formatCanvasPixels(draft), disabled: true }]
      : []),
  ];

  const handleAspectSelect = (nextId: string) => {
    const preset = CANVAS_ASPECT_PRESETS.find(item => item.id === nextId);
    if (preset === undefined) return;
    commit(canvasForAspectPreset(preset, currentShortEdge));
  };

  const handleTierSelect = (nextId: string) => {
    const tier = CANVAS_RESOLUTION_TIERS.find(item => item.id === nextId);
    if (tier === undefined) return;
    commit(canvasForResolutionTier(draft, tier.shortEdge));
  };

  const handleSwap = () => {
    if (draft.width === draft.height) return;
    commit(swapCanvasOrientation(draft));
  };

  return <>
    <Row label={t("settings.aspectRatio")}>
      <SelectField
        label={t("settings.aspectRatio")}
        value={aspectValue}
        options={aspectOptions}
        size="long"
        showHintInTrigger
        disabled={disabled}
        onChange={handleAspectSelect}
      />
    </Row>
    <Row label={t("settings.resolution")}>
      <SelectField
        label={t("settings.resolution")}
        value={tierValue}
        options={tierOptions}
        size="long"
        showHintInTrigger
        disabled={disabled}
        onChange={handleTierSelect}
      />
    </Row>
    <Row label={t("settings.canvasSize")}>
      <div
        className="nle-canvas-size-row"
        ref={group}
        role="group"
        aria-label={t("settings.canvasSize")}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) submitDraft(); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") submitDraft();
          else if (event.key === "Escape") writeDraft(canvas);
        }}
      >
        <NumberField
          label={t("settings.canvasWidth")}
          prefix="W"
          min={CANVAS_MIN_SIDE}
          max={CANVAS_MAX_SIDE}
          whole
          value={draft.width}
          disabled={disabled}
          onCommit={(width, source) => editSide("width", width, source)}
        />
        <button
          type="button"
          className="icon-button nle-canvas-size-btn"
          aria-pressed={lockAspect}
          title={lockAspect ? t("export.aspectLocked") : t("export.aspectUnlocked")}
          aria-label={lockAspect ? t("export.unlockAspect") : t("export.lockAspect")}
          disabled={disabled}
          onClick={() => {
            if (!lockAspect && latest.current.height > 0) {
              ratioAnchor.current = latest.current.width / latest.current.height;
            }
            setLockAspect(value => !value);
          }}
        >
          {lockAspect ? <Link2 size={14}/> : <Unlink2 size={14}/>}
        </button>
        <NumberField
          label={t("settings.canvasHeight")}
          prefix="H"
          min={CANVAS_MIN_SIDE}
          max={CANVAS_MAX_SIDE}
          whole
          value={draft.height}
          disabled={disabled}
          onCommit={(height, source) => editSide("height", height, source)}
        />
        <button
          type="button"
          className="icon-button nle-canvas-size-btn"
          title={t("settings.swapOrientation")}
          aria-label={t("settings.swapOrientation")}
          disabled={disabled || draft.width === draft.height}
          onClick={handleSwap}
        >
          <ArrowLeftRight size={14}/>
        </button>
      </div>
    </Row>
  </>;
}

const noopSubscribe = () => () => {};
const readZero = () => 0;

function valLoopKey(loop: NleAnimationLoop): NleMessageKey {
  switch (loop) {
    case "cycle": return "driver.loop.cycle";
    case "pingpong": return "driver.loop.pingpong";
    case "offset": return "driver.loop.offset";
    case "continue": return "driver.loop.continue";
  }
}

function formatValLive(value: NleAnimatedValue | undefined): string {
  if (value === undefined) return "—";
  const fmt = inspectorNumberFormat();
  if (typeof value === "number") return fmt.display(value, 2);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return value.length > 18 ? `${value.slice(0, 15)}…` : value;
  if (Array.isArray(value)) return `[${value.map(v => fmt.display(v, 1)).join(", ")}]`;
  return "path";
}

function SharedValueChannelRow({
  channel,
  disabled,
  onUpdate,
  onRemove,
}: {
  readonly channel: NleStudioValueChannelProjection;
  readonly disabled: boolean;
  readonly onUpdate: (name: string | null) => void;
  readonly onRemove: () => void;
}) {
  const t = useNleT();
  const driverCtx = useContext(FieldDriverContext);
  const compiled = useMemo(() => {
    try {
      const compSec = Math.max(1e-6, driverCtx?.compositionDurationSeconds ?? 1);
      const duration = { ticks: String(Math.max(1, Math.round(compSec * 1_000_000))), timeBase: { numerator: 1, denominator: 1_000_000 } };
      return compileNleAnimatedTrack(channel.track, duration, 0);
    } catch {
      return undefined;
    }
  }, [channel.track, driverCtx?.compositionDurationSeconds]);
  const frame = useSyncExternalStore(
    driverCtx !== undefined ? driverCtx.playheadClock.subscribe : noopSubscribe,
    driverCtx !== undefined ? driverCtx.playheadClock.read : readZero,
  );
  const fps = driverCtx?.fps ?? 30;
  const liveValue = useMemo(() => {
    if (compiled === undefined) return undefined;
    try {
      return evaluateCompiledNleAnimatedTrack(compiled, fps > 0 ? Math.max(0, frame / fps) : 0);
    } catch {
      return undefined;
    }
  }, [compiled, frame, fps]);
  const refCount = channel.referencedBy.length;
  const refLabels = channel.referencedBy.map(entry => entry.label).join(", ");
  const summaryParts = [
    channel.type,
    t("val.keyframeCount", { count: channel.keyframeCount }),
    ...(channel.loop === undefined ? [] : [t(valLoopKey(channel.loop))]),
    refCount > 0 ? t("val.refCount", { count: refCount }) : t("val.unused"),
  ];
  return (
    <div className="nle-val-item">
      <div className="nle-val-head">
        <TextField
          label={t("val.nameAria", { id: channel.id })}
          value={channel.name ?? ""}
          placeholder={channel.id}
          disabled={disabled}
          onCommit={value => {
            const trimmed = value.trim();
            const current = channel.name ?? "";
            if (trimmed !== current) onUpdate(trimmed.length === 0 ? null : trimmed);
          }}
        />
        <IconButton
          label={refCount > 0
            ? t("val.cannotDeleteInUse", { refs: refLabels })
            : t("val.delete", { name: channel.name ?? channel.id })}
          disabled={disabled || refCount > 0}
          onClick={onRemove}
        >
          <Trash2 size={14}/>
        </IconButton>
      </div>
      <div className="nle-val-meta">
        <span title={refCount > 0 ? refLabels : undefined}>{summaryParts.join(" · ")}</span>
        <span className="nle-val-live">{formatValLive(liveValue)}</span>
      </div>
    </div>
  );
}

export function TimelineSettings({ name, canvas, colorSpace, endFrame, editRate, values, disabled, onName, onCanvas, onColorSpace, onEditRate, onUpdateVal, onRemoveVal }: {
  readonly name: string;
  readonly canvas: NleCanvas;
  readonly colorSpace: NlePictureColorSpace;
  readonly disabled: boolean;
  readonly endFrame: number;
  readonly editRate: TemporalRate;
  readonly values?: readonly NleStudioValueChannelProjection[] | undefined;
  readonly onName: (name: string) => void;
  readonly onCanvas: (canvas: NleCanvas) => Promise<void> | undefined;
  readonly onColorSpace: (colorSpace: NlePictureColorSpace) => void;
  readonly onEditRate: (rate: TemporalRate) => void;
  readonly onUpdateVal?: (val: string, name: string | null) => void;
  readonly onRemoveVal?: (val: string) => void;
}) {
  const t = useNleT();
  const fps = editRate.numerator / editRate.denominator;
  return <>
    <Section title={t("settings.currentTimeline")}>
      <Row label={t("settings.name")}><TextField label={t("settings.timelineName")} value={name} disabled={disabled}
        onCommit={value => { const trimmed = value.trim(); if (trimmed && trimmed !== name) onName(trimmed); }}/>
      </Row>
      <CanvasSizeFields canvas={canvas} disabled={disabled} onCommit={onCanvas}/>
      <Row label={t("settings.colorSpace")}>
        <SelectField
          label={t("settings.colorSpace")}
          value={colorSpace}
          disabled={disabled}
          options={[
            { value: "srgb", label: t("settings.colorSpace.srgb") },
            { value: "linear-srgb", label: t("settings.colorSpace.linearSrgb") },
          ]}
          onChange={value => {
            if ((value === "srgb" || value === "linear-srgb") && value !== colorSpace) onColorSpace(value);
          }}
        />
      </Row>
      <Row label={t("settings.duration")}><output>{timecode(endFrame, fps)}</output></Row>
    </Section>
    {values !== undefined && values.length > 0 && (
      <Section title={t("val.section")}>
        <div className="nle-val-list">
          {values.map(channel => (
            <SharedValueChannelRow
              key={channel.id}
              channel={channel}
              disabled={disabled}
              onUpdate={nextName => onUpdateVal?.(channel.id, nextName)}
              onRemove={() => onRemoveVal?.(channel.id)}
            />
          ))}
        </div>
      </Section>
    )}
    <Section title={t("settings.document")}>
      <Row label={t("settings.editFrameRate")}>
        <FrameRateField label={t("settings.editFrameRate")} value={editRate} disabled={disabled} onChange={onEditRate}/>
      </Row>
    </Section>
  </>;
}
