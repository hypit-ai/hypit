import type { NleCanvas, NlePictureColorSpace, NlePictureDisplayTransform } from "@hypit/nle";
import type { TemporalRate } from "@hypit/temporal/algebra";
import { ArrowLeftRight, Link2, Unlink2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
import { FrameRateField } from "./FrameRateField.js";
import { useNleT } from "./i18n.js";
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

export function TimelineSettings({ name, canvas, colorSpace, displayTransform, endFrame, editRate, disabled, onName, onCanvas, onColorSpace, onDisplayTransform, onEditRate }: {
  readonly name: string;
  readonly canvas: NleCanvas;
  readonly colorSpace: NlePictureColorSpace;
  readonly displayTransform: NlePictureDisplayTransform;
  readonly disabled: boolean;
  readonly endFrame: number;
  readonly editRate: TemporalRate;
  readonly onName: (name: string) => void;
  readonly onCanvas: (canvas: NleCanvas) => Promise<void> | undefined;
  readonly onColorSpace: (colorSpace: NlePictureColorSpace) => void;
  readonly onDisplayTransform: (displayTransform: NlePictureDisplayTransform) => void;
  readonly onEditRate: (rate: TemporalRate) => void;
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
      {colorSpace === "linear-srgb" && (
        <Row label={t("settings.displayTransform")}>
          <SelectField
            label={t("settings.displayTransform")}
            value={displayTransform}
            disabled={disabled}
            options={[
              { value: "standard", label: t("settings.displayTransform.standard") },
              { value: "filmic", label: t("settings.displayTransform.filmic") },
              { value: "agx", label: t("settings.displayTransform.agx") },
            ]}
            onChange={value => {
              if ((value === "standard" || value === "filmic" || value === "agx") && value !== displayTransform) {
                onDisplayTransform(value);
              }
            }}
          />
        </Row>
      )}
      <Row label={t("settings.duration")}><output>{timecode(endFrame, fps)}</output></Row>
    </Section>
    <Section title={t("settings.document")}>
      <Row label={t("settings.editFrameRate")}>
        <FrameRateField label={t("settings.editFrameRate")} value={editRate} disabled={disabled} onChange={onEditRate}/>
      </Row>
    </Section>
  </>;
}
