import { studioText as localize } from "./studio-locale.js";
import { Dialog } from "@base-ui/react/dialog";
import type { HtmlVideoDeliveryProfile, HtmlVideoRenderer } from "@hypit/picture-program/video";
import { assertProjectRelativePath } from "@hypit/project";
import type { TemporalRate } from "@hypit/temporal/algebra";
import { ArrowUpFromLine } from "lucide-react";
import { useEffect, useState } from "react";
import type { NleStudioActionObservation, NleStudioDeliveryActionObservation, NleStudioOpenProjection } from "@hypit/nle/session/protocol";
import { cancelAction, readAction, resolveStudioUrl, startAction } from "./api.js";
import { NumberField, Row, SelectField } from "./controls.js";
import { FrameRateField } from "./FrameRateField.js";

const qualities = [
  { value: "draft", zh: "草稿", en: "Draft" },
  { value: "standard", zh: "标准", en: "Standard" },
  { value: "high", zh: "高", en: "High" },
] as const;
const rendererLabels = { chromium: "Chromium", electron: "Electron" } as const;
const encoderLabels: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  webcodecs: { zh: "WebCodecs 硬件编码", en: "WebCodecs hardware" },
  h264_videotoolbox: { zh: "VideoToolbox 硬件编码", en: "VideoToolbox hardware" },
  h264_nvenc: { zh: "NVENC 硬件编码", en: "NVENC hardware" },
  h264_amf: { zh: "AMF 硬件编码", en: "AMF hardware" },
  h264_qsv: { zh: "QuickSync 硬件编码", en: "QuickSync hardware" },
  h264_vaapi: { zh: "VAAPI 硬件编码", en: "VAAPI hardware" },
  h264_mf: { zh: "MediaFoundation 硬件编码", en: "MediaFoundation hardware" },
  libx264: { zh: "libx264 软件编码", en: "libx264 software" },
};
function formatEncoderLabel(encoder: string): string {
  const entry = encoderLabels[encoder];
  return entry ? localize(entry.zh, entry.en) : encoder;
}

function deliveryAction(action: NleStudioActionObservation): NleStudioDeliveryActionObservation {
  if (action.kind !== "delivery") throw new Error(localize("Studio 返回了意外的操作类型。", "Studio returned an unexpected action type."));
  return action;
}

function destinationError(path: string): string | undefined {
  try { assertProjectRelativePath(path); }
  catch { return localize("请输入项目内的相对路径。", "Enter a path relative to the project."); }
  if (/[<>:"|?*\u0000-\u001f]/u.test(path)) return localize("输出路径含有无效字符。", "The output path contains invalid characters.");
  if (!/\.mp4$/iu.test(path)) return localize("输出文件名须以 .mp4 结尾。", "The output filename must end in .mp4.");
}

export function ExportVideo({
  session,
  disabled,
}: {
  session: NleStudioOpenProjection;
  disabled: boolean;
}) {
  const [action, setAction] = useState<NleStudioDeliveryActionObservation>();
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const [path, setPath] = useState<string>();
  const [submittedPath, setSubmittedPath] = useState<string>();
  const [outputWidth, setWidth] = useState<number>();
  const [outputHeight, setHeight] = useState<number>();
  const [outputRate, setOutputRate] = useState<TemporalRate>();
  const [quality, setQuality] = useState<HtmlVideoDeliveryProfile["picture"]["quality"]>("standard");
  const [requestedRenderer, setRenderer] = useState<HtmlVideoRenderer>();
  const pending = action?.state === "queued" || action?.state === "running";
  const pendingHandle = pending ? action?.handle : undefined;
  useEffect(() => {
    if (pendingHandle === undefined) return;
    let active = true;
    const poll = async () => {
      while (active) {
        await new Promise<void>(resolve => window.setTimeout(resolve, 300));
        if (!active) return;
        try {
          const value = deliveryAction(await readAction(pendingHandle));
          if (!active) return;
          setFailure("");
          setAction(value);
          if (value.state !== "queued" && value.state !== "running") return;
        } catch (error) {
          if (active) setFailure(error instanceof Error ? error.message : String(error));
        }
      }
    };
    void poll();
    return () => { active = false; };
  }, [pendingHandle]);

  const delivery = session.delivery;
  if (delivery.state !== "available") return null;
  const qualityOptions = qualities.map(({ value, zh, en }) => ({ value, label: localize(zh, en) }));
  const renderer = requestedRenderer ?? delivery.defaultRenderer;
  const rendererOptions = delivery.renderers.map(option => ({
    value: option.renderer,
    label: option.state === "available" ? rendererLabels[option.renderer]
      : `${rendererLabels[option.renderer]}${localize("（不可用）", " (unavailable)")}`,
    ...(option.state === "available" ? {} : { disabled: true, title: option.diagnostic }),
  }));
  const rendererError = renderer === undefined
    ? delivery.renderers.flatMap(option => option.state === "unavailable" ? [option.diagnostic] : []).join(" / ") || localize("本机没有可用的导出方式。", "No export renderer is available.")
    : undefined;
  const filename = (session.project.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim() || "Hypit") + ".mp4";
  const destination = (path ?? `exports/${filename}`).trim();
  const width = outputWidth ?? Math.ceil(delivery.width / 2) * 2;
  const height = outputHeight ?? Math.ceil(delivery.height / 2) * 2;
  const frameRate = outputRate ?? session.timeline.scene.editRate;
  const busy = starting || pending || cancelling;
  const pathError = destinationError(destination);
  const validation = rendererError ?? pathError
    ?? (width % 2 !== 0 || height % 2 !== 0 ? localize("MP4 的宽度和高度须为偶数。", "MP4 requires even width and height.") : undefined);
  const begin = async () => {
    if (busy || disabled || !delivery.hasProgramme || validation !== undefined || renderer === undefined) return;
    setStarting(true);
    setAction(undefined);
    setSubmittedPath(destination);
    setFailure("");
    try {
      setAction(deliveryAction(await startAction({
        kind: "delivery",
        expectedProjectRevision: session.status.projectRevision,
        destination,
        renderer,
        profile: {
          picture: { width, height, frameRate, background: "#000000", quality },
          audio: { channels: 2, sampleRate: 48000 },
        },
      })));
    } catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
    finally { setStarting(false); }
  };
  const stop = async () => {
    if (action === undefined) return;
    setCancelling(true);
    try { setAction(deliveryAction(await cancelAction(action.handle))); }
    catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
    finally { setCancelling(false); }
  };
  const progress = action?.state === "running" ? action.progress : undefined;
  const visual = progress?.phase === "visual" ? progress : undefined;
  const stageLabel = visual !== undefined
    ? visual.attempt === "retry" ? localize("正在用 Electron 截图重试", "Retrying with Electron frame capture") : localize("正在渲染画面", "Rendering picture")
    : progress?.phase === "audio" ? localize("正在处理音频", "Processing audio")
    : progress?.phase === "mux" ? localize("正在封装 MP4", "Muxing MP4") : localize("正在准备导出", "Preparing export");
  const error = failure || (action?.state === "failed" && action.diagnostic);
  const execution = action?.state === "complete" ? action.result.execution : undefined;
  const hardwareSummary = delivery.hardware === undefined ? undefined : [
    formatEncoderLabel(delivery.hardware.videoEncoder),
    delivery.hardware.gpuRenderer
      ? (delivery.hardware.hardwareGpu === false
          ? localize(`⚠️ 软件渲染 (${delivery.hardware.gpuRenderer})`, `⚠️ Software GPU (${delivery.hardware.gpuRenderer})`)
          : delivery.hardware.gpuRenderer)
      : undefined,
  ].filter(Boolean).join(" · ");
  const executionLabel = execution === undefined ? undefined : [
    rendererLabels[execution.renderer],
    execution.capture === "shared-texture"
      ? localize("GPU 共享纹理", "Shared GPU texture")
      : execution.capture === "raw-rgba"
        ? localize("原始帧直传", "Raw RGBA stream")
        : localize("截图帧缓冲", "Frame buffer"),
    formatEncoderLabel(execution.encoder),
    execution.hardwareGpu === false
      ? localize("⚠️ 软件渲染", "⚠️ Software GPU")
      : execution.gpuRenderer,
    execution.throughputFps !== undefined ? `${execution.throughputFps.toFixed(1)} fps` : undefined,
  ].filter(Boolean).join(" · ");
  const progressLabel = visual === undefined ? undefined
    : `${visual.completedFrames} / ${visual.totalFrames} ${localize("帧", "frames")}`;
  return <Dialog.Root>
    <Dialog.Trigger className="button primary nle-export-trigger" disabled={!action && !starting && (disabled || !delivery.hasProgramme)}>
      <ArrowUpFromLine size={13} strokeWidth={1.9} aria-hidden="true"/><span>{localize("导出", "Export")}</span>
    </Dialog.Trigger>
    <Dialog.Portal><Dialog.Backdrop className="studio-dialog-backdrop"/><Dialog.Popup className="studio-dialog nle-editor-dialog nle-export-dialog">
      <Dialog.Title>{localize("导出 MP4", "Export MP4")}</Dialog.Title>
      <form onSubmit={event => { event.preventDefault(); void begin(); }}>
        <Row label={localize("项目内路径", "Project path")}>
          <input className="nle-text-field" data-field-size="long" aria-label={localize("项目内输出路径", "Project output path")} aria-invalid={pathError !== undefined}
            spellCheck={false} value={path ?? destination} disabled={busy} onChange={event => setPath(event.target.value)}/>
        </Row>
        <Row label={localize("输出尺寸", "Output size")}>
          <div className="nle-field-pair" role="group" aria-label={localize("输出尺寸", "Output size")}>
            <NumberField label={localize("输出宽度", "Output width")} prefix="W" min={2} whole value={width} disabled={busy} onCommit={setWidth}/>
            <NumberField label={localize("输出高度", "Output height")} prefix="H" min={2} whole value={height} disabled={busy} onCommit={setHeight}/>
          </div>
        </Row>
        <Row label={localize("帧率", "Frame rate")}><FrameRateField label={localize("导出帧率", "Export frame rate")} value={frameRate} disabled={busy}
          onChange={setOutputRate} menuClassName="nle-export-menu"/></Row>
        <Row label={localize("质量", "Quality")}><SelectField label={localize("画面质量", "Picture quality")} value={quality} options={qualityOptions} disabled={busy}
          menuClassName="nle-export-menu" onChange={value => {
            const selected = qualityOptions.find(option => option.value === value);
            if (selected !== undefined) setQuality(selected.value);
          }}/></Row>
        <Row label={localize("导出方式", "Renderer")}><SelectField label={localize("导出方式", "Renderer")} value={renderer ?? ""} options={rendererOptions}
          size="long" disabled={busy || renderer === undefined} menuClassName="nle-export-menu" onChange={value => {
            const selected = delivery.renderers.find(option => option.renderer === value && option.state === "available");
            if (selected !== undefined) setRenderer(selected.renderer);
          }}/></Row>
        {hardwareSummary && !executionLabel && <p className="nle-export-hardware" role="note">{localize("硬件加速：", "Acceleration: ")}{hardwareSummary}</p>}
        {(validation || error) && <p role="alert">{validation || error}</p>}
        {(starting || pending) && <div className="nle-export-progress">
          <div className="nle-export-progress-label">
            <p role="status">{stageLabel}</p>
            {visual && <span aria-hidden="true">{progressLabel}</span>}
          </div>
          {visual && <progress aria-label={localize("画面渲染进度", "Picture rendering progress")}
            aria-valuetext={progressLabel}
            value={visual.completedFrames} max={visual.totalFrames}/>}
        </div>}
        {action?.state === "cancelled" && <p role="status">{localize("已取消导出", "Export cancelled")}</p>}
        {action?.state === "complete" && <p role="status">{localize("导出完成，已保存到 ", "Export saved to ")}<code>{submittedPath}</code></p>}
        {executionLabel && <p title={execution !== undefined && "fallbackReason" in execution ? execution.fallbackReason : undefined}>{executionLabel}</p>}
        <footer>
          <Dialog.Close className="button">{localize("关闭", "Close")}</Dialog.Close>
          {pending ? <button type="button" className="button" disabled={cancelling} onClick={() => void stop()}>{localize("取消导出", "Cancel export")}</button>
            : <>
              {action?.state === "complete" && <a className="button" href={resolveStudioUrl(action.result.resource)}
                download={submittedPath?.split("/").at(-1)}>{localize("下载 MP4", "Download MP4")}</a>}
              <button type="submit" className="button primary" disabled={busy || disabled || !delivery.hasProgramme || validation !== undefined}>
                {action?.state === "complete" ? localize("再次导出", "Export again") : localize("开始导出", "Start export")}
              </button>
            </>}
        </footer>
      </form>
    </Dialog.Popup></Dialog.Portal>
  </Dialog.Root>;
}
