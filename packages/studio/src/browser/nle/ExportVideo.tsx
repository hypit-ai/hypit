import { Dialog } from "@base-ui/react/dialog";
import { DEFAULT_PICTURE_OUTPUT_BACKGROUND } from "@hypit/picture-program";
import type { HtmlVideoDeliveryProfile } from "@hypit/picture-program/video";
import { assertProjectRelativePath } from "@hypit/project";
import type { TemporalRate } from "@hypit/temporal/algebra";
import { ArrowUpFromLine, Check, CircleAlert, Link2, Unlink2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { NleStudioActionObservation, NleStudioDeliveryActionObservation, NleStudioOpenProjection } from "@hypit/nle/session/protocol";
import { cancelAction, openActionFolder, readAction, resolveStudioUrl, startAction } from "./api.js";
import { NumberField, Row, SelectField } from "./controls.js";
import { FrameRateField } from "./FrameRateField.js";
import { nleT, useNleT, type NleMessageKey } from "./i18n.js";

type ExportQuality = HtmlVideoDeliveryProfile["picture"]["quality"];

const bitrateTiers: readonly { readonly value: ExportQuality; readonly labelKey: NleMessageKey; readonly mbps1080p30: number }[] = [
  { value: "draft", labelKey: "export.quality.draft", mbps1080p30: 6 },
  { value: "standard", labelKey: "export.quality.standard", mbps1080p30: 14 },
  { value: "high", labelKey: "export.quality.high", mbps1080p30: 26 },
];

const resolutionShortEdges = [
  { id: "720p", label: "720p", shortEdge: 720 },
  { id: "1080p", label: "1080p", shortEdge: 1080 },
  { id: "1440p", label: "2K", shortEdge: 1440 },
  { id: "2160p", label: "4K", shortEdge: 2160 },
] as const;

type ResolutionPresetOption = {
  readonly id: string;
  readonly label: string;
  readonly width: number;
  readonly height: number;
};

function evenSize(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}

function buildResolutionPresets(sourceWidth: number, sourceHeight: number, sourceLabel: string): readonly ResolutionPresetOption[] {
  const nativeW = Math.max(2, Math.ceil(sourceWidth / 2) * 2);
  const nativeH = Math.max(2, Math.ceil(sourceHeight / 2) * 2);
  const ratio = nativeW / nativeH;
  const presets: ResolutionPresetOption[] = [{
    id: "source",
    label: sourceLabel,
    width: nativeW,
    height: nativeH,
  }];
  const seen = new Set([`${nativeW}x${nativeH}`]);
  for (const tier of resolutionShortEdges) {
    const isLandscape = nativeW >= nativeH;
    const width = isLandscape ? evenSize(tier.shortEdge * ratio) : tier.shortEdge;
    const height = isLandscape ? tier.shortEdge : evenSize(tier.shortEdge / ratio);
    const key = `${width}x${height}`;
    if (seen.has(key)) continue;
    seen.add(key);
    presets.push({ id: tier.id, label: tier.label, width, height });
  }
  return presets;
}

function defaultExportStem(projectName: string): string {
  const cleaned = projectName
    .trim()
    .replace(/\s+/gu, "-")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "_")
    .replace(/\.mp4$/iu, "")
    .replace(/^-+|-+$/gu, "");
  return cleaned || "Hypit";
}

function resolveExportDestination(stemInput: string): string {
  const cleaned = stemInput.trim().replace(/\.mp4$/iu, "");
  if (cleaned.length === 0) return "";
  return cleaned.includes("/") ? `${cleaned}.mp4` : `exports/${cleaned}.mp4`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatDuration(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function computeVideoBitrateBps(quality: ExportQuality, width: number, height: number, fps: number): number {
  const tier = bitrateTiers.find(entry => entry.value === quality) ?? bitrateTiers[1]!;
  const scaleFactor = Math.max(0.25, ((width * height) / (1920 * 1080)) * (Math.max(1, fps) / 30));
  return Math.max(1_500_000, Math.min(100_000_000, Math.round(tier.mbps1080p30 * 1_000_000 * scaleFactor)));
}

function formatMbps(bps: number): string {
  const mbps = bps / 1_000_000;
  return `${mbps >= 10 ? Math.round(mbps) : mbps.toFixed(1)} Mbps`;
}

function deliveryAction(action: NleStudioActionObservation): NleStudioDeliveryActionObservation {
  if (action.kind !== "delivery") throw new Error(nleT("export.unexpectedAction"));
  return action;
}

function stemValidationError(stemInput: string, destination: string, t: ReturnType<typeof useNleT>): string | undefined {
  const trimmed = stemInput.trim().replace(/\.mp4$/iu, "");
  if (trimmed.length === 0) return t("export.enterFilename");
  if (/[<>:"|?*\u0000-\u001f\\]/u.test(trimmed)) return t("export.invalidFilename");
  try { assertProjectRelativePath(destination); }
  catch { return t("export.pathOutsideProject"); }
}

export function ExportVideo({
  session,
  disabled,
}: {
  session: NleStudioOpenProjection;
  disabled: boolean;
}) {
  const t = useNleT();
  const [action, setAction] = useState<NleStudioDeliveryActionObservation>();
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState("");
  const [cancellingHandle, setCancellingHandle] = useState<string>();
  const [openingFolder, setOpeningFolder] = useState(false);
  const [submittedRevision, setSubmittedRevision] = useState<number>();
  const [stemDraft, setStemDraft] = useState<string>();
  const [submittedPath, setSubmittedPath] = useState<string>();
  const [resolutionPreset, setResolutionPreset] = useState<string>("source");
  const [outputWidth, setOutputWidth] = useState<number>();
  const [outputHeight, setOutputHeight] = useState<number>();
  const [lockAspect, setLockAspect] = useState(true);
  const [outputRate, setOutputRate] = useState<TemporalRate>();
  const [quality, setQuality] = useState<ExportQuality>("standard");

  const pending = action?.state === "queued" || action?.state === "running";
  const pendingHandle = pending ? action?.handle : undefined;
  useEffect(() => {
    if (pendingHandle === undefined) return;
    let active = true;
    const poll = async () => {
      while (active) {
        await new Promise<void>(resolve => window.setTimeout(resolve, 250));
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

  useEffect(() => {
    if (action?.state === "complete" && submittedRevision !== undefined && session.status.projectRevision !== submittedRevision) {
      setAction(undefined);
      setFailure("");
    }
  }, [action?.state, submittedRevision, session.status.projectRevision]);

  const delivery = session.delivery;
  if (delivery.state !== "available") return null;

  const renderer = delivery.defaultRenderer;
  const rendererError = renderer === undefined
    ? delivery.renderers.flatMap(option => option.state === "unavailable" ? [option.diagnostic] : []).join(" / ")
      || t("export.noEngine")
    : undefined;

  const presets = buildResolutionPresets(delivery.width, delivery.height, t("export.source"));
  const activePreset = resolutionPreset === "custom"
    ? undefined
    : presets.find(entry => entry.id === resolutionPreset) ?? presets[0]!;
  const nativeRatio = delivery.width / Math.max(1, delivery.height);
  const width = resolutionPreset === "custom" ? (outputWidth ?? presets[0]!.width) : activePreset!.width;
  const height = resolutionPreset === "custom" ? (outputHeight ?? presets[0]!.height) : activePreset!.height;
  const frameRate = outputRate ?? session.timeline.scene.editRate;
  const fps = frameRate.numerator / Math.max(1, frameRate.denominator);
  const editRate = session.timeline.scene.editRate;
  const durationSec = session.timeline.scene.programmeEndFrame * (editRate.denominator / Math.max(1, editRate.numerator));

  const videoBps = computeVideoBitrateBps(quality, width, height, fps);
  const estimatedBytes = Math.round(((videoBps + 192_000) / 8) * Math.max(0, durationSec));

  const activeStem = stemDraft ?? defaultExportStem(session.project.name);
  const destination = resolveExportDestination(activeStem);
  const cancelling = pending && cancellingHandle === action?.handle;
  const busy = starting || pending || cancelling;
  const nameError = stemValidationError(activeStem, destination, t);
  const validation = rendererError ?? nameError
    ?? (width % 2 !== 0 || height % 2 !== 0 ? t("export.evenDimensions") : undefined);

  const resolutionOptions = [
    ...presets.map(entry => ({
      value: entry.id,
      label: entry.label,
      hint: `${entry.width}×${entry.height}`,
    })),
    { value: "custom", label: t("export.custom") },
  ];

  const bitrateOptions = bitrateTiers.map(tier => ({
    value: tier.value,
    label: t(tier.labelKey),
    hint: formatMbps(computeVideoBitrateBps(tier.value, width, height, fps)),
  }));

  const clearCompleted = () => {
    if (action?.state !== "complete") return;
    setAction(undefined);
    setFailure("");
  };

  const handleSelectResolution = (value: string) => {
    clearCompleted();
    if (value === "custom") {
      setOutputWidth(width);
      setOutputHeight(height);
      setResolutionPreset("custom");
      return;
    }
    setResolutionPreset(value);
  };

  const handleWidthCommit = (next: number) => {
    clearCompleted();
    const clamped = evenSize(next);
    setOutputWidth(clamped);
    if (lockAspect) setOutputHeight(evenSize(clamped / nativeRatio));
  };

  const handleHeightCommit = (next: number) => {
    clearCompleted();
    const clamped = evenSize(next);
    setOutputHeight(clamped);
    if (lockAspect) setOutputWidth(evenSize(clamped * nativeRatio));
  };

  const begin = async () => {
    if (busy || disabled || !delivery.hasProgramme || validation !== undefined || renderer === undefined) return;
    setStarting(true);
    setCancellingHandle(undefined);
    setAction(undefined);
    setSubmittedPath(destination);
    setSubmittedRevision(session.status.projectRevision);
    setFailure("");
    try {
      setAction(deliveryAction(await startAction({
        kind: "delivery",
        expectedProjectRevision: session.status.projectRevision,
        destination,
        renderer,
        profile: {
          picture: { width, height, frameRate, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND, quality },
          audio: { channels: 2, sampleRate: 48000 },
        },
      })));
    } catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
    finally { setStarting(false); }
  };

  const openFolder = async () => {
    if (action?.state !== "complete" || openingFolder) return;
    setOpeningFolder(true);
    setFailure("");
    try { await openActionFolder(action.handle); }
    catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
    finally { setOpeningFolder(false); }
  };

  const stop = async () => {
    if (action === undefined || cancelling) return;
    const handle = action.handle;
    setCancellingHandle(handle);
    try {
      const next = deliveryAction(await cancelAction(handle));
      setAction(next);
      if (next.state !== "queued" && next.state !== "running") {
        setCancellingHandle(undefined);
      }
    } catch (error) {
      setCancellingHandle(undefined);
      setFailure(error instanceof Error ? error.message : String(error));
    }
  };

  const progress = action?.state === "running" ? action.progress : undefined;
  const visual = progress?.phase === "visual" ? progress : undefined;
  const stageLabel = cancelling
    ? t("export.cancelling")
    : visual !== undefined
      ? t("export.phase.rendering")
      : progress?.phase === "audio" ? t("export.phase.audio")
      : progress?.phase === "mux" ? t("export.phase.mux") : t("export.phase.preparing");
  const percent = visual && visual.totalFrames > 0
    ? Math.min(100, Math.round((visual.completedFrames / visual.totalFrames) * 100))
    : undefined;
  const progressLabel = visual === undefined ? undefined
    : `${percent}% (${visual.completedFrames}/${visual.totalFrames} ${t("export.frames")})`;

  const error = failure || (action?.state === "failed" && action.diagnostic);
  const alertMessage = validation || error || undefined;
  const fpsText = Number.isInteger(fps) ? String(fps) : fps.toFixed(2).replace(/\.?0+$/u, "");
  const statusTone = alertMessage
    ? "error"
    : !starting && !pending && action?.state === "complete"
      ? "complete"
      : undefined;

  return <Dialog.Root>
    <Dialog.Trigger className="button primary nle-export-trigger" disabled={!action && !starting && (disabled || !delivery.hasProgramme)}>
      <ArrowUpFromLine size={13} strokeWidth={1.9} aria-hidden="true"/><span>{t("export.button")}</span>
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="studio-dialog-backdrop"/>
      <Dialog.Popup className="studio-dialog nle-editor-dialog nle-export-dialog" initialFocus={false}>
        <Dialog.Title>{t("export.title")}</Dialog.Title>
        <form onSubmit={event => { event.preventDefault(); if (action?.state !== "complete") void begin(); }}>
          <div className="nle-export-fields">
            <Row label={t("export.filename")}>
              <div className="nle-export-filename" data-invalid={nameError !== undefined || undefined} title={destination || undefined}>
                {!activeStem.includes("/") && <span className="nle-export-filename-affix" aria-hidden="true">exports/</span>}
                <input className="nle-export-filename-input" aria-label={t("export.filenameAria")}
                  aria-invalid={nameError !== undefined} spellCheck={false}
                  value={activeStem} disabled={busy} onChange={event => { clearCompleted(); setStemDraft(event.target.value); }}/>
                <span className="nle-export-filename-affix" aria-hidden="true">.mp4</span>
              </div>
            </Row>
            <Row label={t("export.resolution")}>
              <div className={`nle-export-resolution${resolutionPreset === "custom" ? " is-custom" : ""}`}>
                <SelectField label={t("export.resolutionAria")} value={resolutionPreset} options={resolutionOptions}
                  size={resolutionPreset === "custom" ? "short" : "long"} showHintInTrigger disabled={busy} onChange={handleSelectResolution}/>
                {resolutionPreset === "custom" && <div className="nle-export-custom-size" role="group" aria-label={t("export.sizeAria")}>
                  <NumberField label={t("export.widthAria")} prefix="W" min={2} whole value={width} disabled={busy} onCommit={handleWidthCommit}/>
                  <button type="button" className="icon-button nle-export-aspect-lock" aria-pressed={lockAspect}
                    title={lockAspect ? t("export.aspectLocked") : t("export.aspectUnlocked")}
                    aria-label={lockAspect ? t("export.unlockAspect") : t("export.lockAspect")}
                    disabled={busy} onClick={() => setLockAspect(value => !value)}>
                    {lockAspect ? <Link2 size={14}/> : <Unlink2 size={14}/>}
                  </button>
                  <NumberField label={t("export.heightAria")} prefix="H" min={2} whole value={height} disabled={busy} onCommit={handleHeightCommit}/>
                </div>}
              </div>
            </Row>
            <Row label={t("export.frameRate")}>
              <FrameRateField label={t("export.frameRateAria")} value={frameRate} timelineRate={editRate} size="long" disabled={busy}
                onChange={rate => { clearCompleted(); setOutputRate(rate); }}/>
            </Row>
            <Row label={t("export.bitrate")}>
              <SelectField label={t("export.bitrateAria")} value={quality} options={bitrateOptions}
                size="long" showHintInTrigger disabled={busy} onChange={value => {
                  const selected = bitrateTiers.find(option => option.value === value);
                  if (selected !== undefined) { clearCompleted(); setQuality(selected.value); }
                }}/>
            </Row>
          </div>
          <div className="nle-export-status" data-tone={statusTone}>
            {alertMessage ? (
              <div className="nle-export-status-row">
                <CircleAlert size={14} className="nle-export-status-icon is-error" aria-hidden="true"/>
                <p className="nle-export-alert" role="alert" title={alertMessage}>{alertMessage}</p>
              </div>
            ) : (starting || pending) ? (
              <div className="nle-export-progress">
                <div className="nle-export-progress-label">
                  <p role="status">{stageLabel}</p>
                  {progressLabel && <span aria-hidden="true">{progressLabel}</span>}
                </div>
                {visual && <progress aria-label={t("export.progressAria")}
                  aria-valuetext={progressLabel}
                  value={visual.completedFrames} max={visual.totalFrames}/>}
              </div>
            ) : action?.state === "cancelled" ? (
              <p className="nle-export-note" role="status">{t("export.cancelled")}</p>
            ) : action?.state === "complete" ? (
              <div className="nle-export-status-row">
                <Check size={14} className="nle-export-status-icon is-success" aria-hidden="true"/>
                <p className="nle-export-complete" role="status" title={submittedPath}>
                  {t("export.savedTo")}<code>{submittedPath}</code>
                </p>
              </div>
            ) : (
              <div className="nle-export-summary">
                <span className="nle-export-summary-spec">
                  <span>{width}×{height}</span>
                  <span>{fpsText} fps</span>
                  {durationSec > 0 && <span>{formatDuration(durationSec)}</span>}
                </span>
                {durationSec > 0 && (
                  <span className="nle-export-summary-size">{t("export.estimatedSize", { size: formatBytes(estimatedBytes) })}</span>
                )}
              </div>
            )}
          </div>
          <footer className="nle-export-footer">
            <div className="nle-export-footer-actions">
              <Dialog.Close className="button">{t("common.close")}</Dialog.Close>
              {pending ? <button type="button" className="button" disabled={cancelling} onClick={() => void stop()}>{t("export.cancel")}</button>
                : action?.state === "complete" ? <>
                  <a className="button" href={resolveStudioUrl(action.result.resource)}
                    download={submittedPath?.split("/").at(-1)}>{t("export.download")}</a>
                  <button type="button" className="button primary" disabled={openingFolder} onClick={() => void openFolder()}>
                    {t("export.openFolder")}
                  </button>
                </> : <button type="submit" className="button primary" disabled={busy || disabled || !delivery.hasProgramme || validation !== undefined}>
                  {t("export.start")}
                </button>}
            </div>
          </footer>
        </form>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}
