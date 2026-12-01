import { Dialog } from "@base-ui/react/dialog";
import type { HtmlVideoDeliveryProfile, HtmlVideoRenderer } from "@hypit/html-video";
import { assertProjectRelativePath } from "@hypit/project";
import type { TemporalRate } from "@hypit/temporal/algebra";
import { ArrowUpFromLine } from "lucide-react";
import { useEffect, useState } from "react";
import type { NleStudioActionObservation, NleStudioDeliveryActionObservation, NleStudioOpenProjection } from "../protocol.js";
import { cancelAction, readAction, startAction } from "./api.js";
import { NumberField, Row, SelectField } from "./controls.js";
import { FrameRateField } from "./FrameRateField.js";

const qualityOptions = [
  { value: "draft", label: "草稿" },
  { value: "standard", label: "标准" },
  { value: "high", label: "高" },
] as const;
const rendererLabels = { chromium: "Chromium", electron: "Electron" } as const;

function deliveryAction(action: NleStudioActionObservation): NleStudioDeliveryActionObservation {
  if (action.kind !== "delivery") throw new Error("Studio 返回了意外的操作类型。");
  return action;
}

function destinationError(path: string): string | undefined {
  try { assertProjectRelativePath(path); }
  catch { return "请输入项目内的相对路径。"; }
  if (/[<>:"|?*\u0000-\u001f]/u.test(path)) return "输出路径含有无效字符。";
  if (!/\.mp4$/iu.test(path)) return "输出文件名须以 .mp4 结尾。";
}

export function ExportVideo({ session, disabled }: { session: NleStudioOpenProjection; disabled: boolean }) {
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
  const renderer = requestedRenderer ?? delivery.defaultRenderer;
  const rendererOptions = delivery.renderers.map(option => ({
    value: option.renderer,
    label: option.state === "available" ? rendererLabels[option.renderer] : `${rendererLabels[option.renderer]}（不可用）`,
    ...(option.state === "available" ? {} : { disabled: true, title: option.diagnostic }),
  }));
  const rendererError = renderer === undefined
    ? delivery.renderers.flatMap(option => option.state === "unavailable" ? [option.diagnostic] : []).join(" · ") || "本机没有可用的导出方式。"
    : undefined;
  const filename = (session.project.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim() || "Hypit") + ".mp4";
  const destination = (path ?? `exports/${filename}`).trim();
  const width = outputWidth ?? Math.ceil(delivery.width / 2) * 2;
  const height = outputHeight ?? Math.ceil(delivery.height / 2) * 2;
  const frameRate = outputRate ?? session.timeline.scene.editRate;
  const busy = starting || pending || cancelling;
  const pathError = destinationError(destination);
  const validation = rendererError ?? pathError
    ?? (width % 2 !== 0 || height % 2 !== 0 ? "MP4 的宽度和高度须为偶数。" : undefined);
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
    ? visual.attempt === "retry" ? "正在用 Electron 截图重试" : "正在渲染画面"
    : progress?.phase === "audio" ? "正在处理音频"
    : progress?.phase === "mux" ? "正在封装 MP4" : "正在准备导出";
  const error = failure || (action?.state === "failed" && action.diagnostic);
  const execution = action?.state === "complete" ? action.result.execution : undefined;
  const executionLabel = execution === undefined ? undefined
    : `${execution.renderer === "chromium" ? "Chromium" : "Electron"} · ${execution.encoder === "webcodecs" ? "WebCodecs" : "FFmpeg"} 编码`;
  return <Dialog.Root>
    <Dialog.Trigger className="button nle-export-trigger" disabled={!action && !starting && (disabled || !delivery.hasProgramme)}>
      <ArrowUpFromLine size={14} strokeWidth={1.8} aria-hidden="true"/>导出
    </Dialog.Trigger>
    <Dialog.Portal><Dialog.Backdrop className="studio-dialog-backdrop"/><Dialog.Popup className="studio-dialog modal nle-export-dialog">
      <Dialog.Title>导出 MP4</Dialog.Title>
      <form onSubmit={event => { event.preventDefault(); void begin(); }}>
        <Row label="项目内路径">
          <input className="nle-text-field" data-field-size="long" aria-label="项目内输出路径" aria-invalid={pathError !== undefined}
            spellCheck={false} value={path ?? destination} disabled={busy} onChange={event => setPath(event.target.value)}/>
        </Row>
        <Row label="输出尺寸">
          <div className="nle-field-pair" role="group" aria-label="输出尺寸">
            <NumberField label="输出宽度" prefix="W" min={2} whole value={width} disabled={busy} onCommit={setWidth}/>
            <NumberField label="输出高度" prefix="H" min={2} whole value={height} disabled={busy} onCommit={setHeight}/>
          </div>
        </Row>
        <Row label="帧率"><FrameRateField label="导出帧率" value={frameRate} disabled={busy}
          onChange={setOutputRate} menuClassName="nle-export-menu"/></Row>
        <Row label="质量"><SelectField label="画面质量" value={quality} options={qualityOptions} disabled={busy}
          menuClassName="nle-export-menu" onChange={value => {
            const selected = qualityOptions.find(option => option.value === value);
            if (selected !== undefined) setQuality(selected.value);
          }}/></Row>
        <Row label="导出方式"><SelectField label="导出方式" value={renderer ?? ""} options={rendererOptions}
          size="long" disabled={busy || renderer === undefined} menuClassName="nle-export-menu" onChange={value => {
            const selected = delivery.renderers.find(option => option.renderer === value && option.state === "available");
            if (selected !== undefined) setRenderer(selected.renderer);
          }}/></Row>
        {(validation || error) && <p role="alert">{validation || error}</p>}
        {(starting || pending) && <div className="nle-export-progress">
          <div className="nle-export-progress-label">
            <p role="status">{stageLabel}</p>
            {visual && <span aria-hidden="true">{visual.completedFrames} / {visual.totalFrames} 帧</span>}
          </div>
          {visual && <progress aria-label="画面渲染进度"
            aria-valuetext={`${visual.completedFrames} / ${visual.totalFrames} 帧`}
            value={visual.completedFrames} max={visual.totalFrames}/>}
        </div>}
        {action?.state === "cancelled" && <p role="status">已取消导出</p>}
        {action?.state === "complete" && <p role="status">导出完成，已保存到 <code>{submittedPath}</code></p>}
        {executionLabel && <p title={execution !== undefined && "fallbackReason" in execution ? execution.fallbackReason : undefined}>{executionLabel}</p>}
        <footer>
          <Dialog.Close className="button">关闭</Dialog.Close>
          {pending ? <button type="button" className="button" disabled={cancelling} onClick={() => void stop()}>取消导出</button>
            : <>
              {action?.state === "complete" && <a className="button" href={action.result.resource}
                download={submittedPath?.split("/").at(-1)}>下载 MP4</a>}
              <button type="submit" className="button primary" disabled={busy || disabled || !delivery.hasProgramme || validation !== undefined}>
                {action?.state === "complete" ? "再次导出" : "开始导出"}
              </button>
            </>}
        </footer>
      </form>
    </Dialog.Popup></Dialog.Portal>
  </Dialog.Root>;
}
