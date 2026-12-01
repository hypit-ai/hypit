import { studioText as localize } from "./studio-locale.js";
import type { NleCanvas } from "@hypit/nle";
import { rational, type TemporalRate } from "@hypit/temporal/algebra";
import { useRef, useState } from "react";
import { NumberField, Row, Section, TextField } from "./controls.js";
import { FrameRateField } from "./FrameRateField.js";
import { inspectorNumberFormat } from "./number-format.js";
import { timecode } from "./timecode.js";

const canvasSideLimit = 8192;
function CanvasSize({ canvas, disabled, onCommit }: {
  readonly canvas: NleCanvas;
  readonly disabled: boolean;
  readonly onCommit: (canvas: NleCanvas) => Promise<void> | undefined;
}) {
  const [draft, setDraft] = useState(canvas);
  const latest = useRef(canvas);
  const group = useRef<HTMLDivElement>(null);
  const submitting = useRef(false);
  const writeDraft = (next: NleCanvas) => {
    latest.current = next;
    setDraft(next);
  };
  const submit = () => {
    const next = latest.current;
    if (disabled || submitting.current || (next.width === canvas.width && next.height === canvas.height)) return;
    submitting.current = true;
    void Promise.resolve(onCommit(next)).finally(() => { submitting.current = false; });
  };
  const editSide = (side: keyof NleCanvas, value: number, source: "input" | "step") => {
    writeDraft({ ...latest.current, [side]: value });
    if (source === "step" && !group.current?.contains(document.activeElement)) submit();
  };
  const ratio = Number.isSafeInteger(draft.width) && Number.isSafeInteger(draft.height)
    ? rational(BigInt(draft.width), BigInt(draft.height)) : undefined;
  return <>
    <Row label={localize("画布尺寸", "Canvas size")}>
      <div className="nle-field-pair" ref={group} role="group" aria-label={localize("画布尺寸", "Canvas size")}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) submit(); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") submit();
          else if (event.key === "Escape") writeDraft(canvas);
        }}>
        <NumberField label={localize("画布宽度", "Canvas width")} prefix="W" min={1} max={canvasSideLimit} value={draft.width} disabled={disabled}
          onCommit={(width, source) => editSide("width", width, source)}/>
        <NumberField label={localize("画布高度", "Canvas height")} prefix="H" min={1} max={canvasSideLimit} value={draft.height} disabled={disabled}
          onCommit={(height, source) => editSide("height", height, source)}/>
      </div>
    </Row>
    <Row label={localize("画幅比例", "Aspect ratio")}><output>{ratio === undefined
      ? `${inspectorNumberFormat().display(Number((draft.width / draft.height).toPrecision(5)))}:1`
      : `${ratio.numerator}:${ratio.denominator}`}</output></Row>
  </>;
}

export function TimelineSettings({ name, canvas, endFrame, editRate, disabled, onName, onCanvas, onEditRate }: {
  readonly name: string;
  readonly canvas: NleCanvas;
  readonly disabled: boolean;
  readonly endFrame: number;
  readonly editRate: TemporalRate;
  readonly onName: (name: string) => void;
  readonly onCanvas: (canvas: NleCanvas) => Promise<void> | undefined;
  readonly onEditRate: (rate: TemporalRate) => void;
}) {
  const fps = editRate.numerator / editRate.denominator;
  return <>
    <Section title={localize("当前时间线", "Current timeline")}>
      <Row label={localize("名称", "Name")}><TextField label={localize("时间线名称", "Timeline name")} value={name} disabled={disabled}
        onCommit={value => { const trimmed = value.trim(); if (trimmed && trimmed !== name) onName(trimmed); }}/>
      </Row>
      <CanvasSize key={`${canvas.width}:${canvas.height}`} canvas={canvas} disabled={disabled} onCommit={onCanvas}/>
      <Row label={localize("时长", "Duration")}><output>{timecode(endFrame, fps)}</output></Row>
    </Section>
    <Section title={localize("剪辑文档", "Document")}>
      <Row label={localize("编辑帧率", "Editing frame rate")}>
        <FrameRateField label={localize("编辑帧率", "Editing frame rate")} value={editRate} disabled={disabled} onChange={onEditRate}/>
      </Row>
    </Section>
  </>;
}
