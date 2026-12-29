import { Dialog } from "@base-ui/react/dialog";
import { evenDimension } from "@hypit/media";
import { defaultNleAudioBusId } from "@hypit/nle";
import { DEFAULT_PICTURE_OUTPUT_BACKGROUND } from "@hypit/picture-program";
import { computeH264TargetBitrate, type PictureAudioFormat, type PictureDeliveryProfile, type PictureVideoDeliveryProfile } from "@hypit/picture-program/video";
import { assertProjectRelativePath } from "@hypit/project";
import type { TemporalRate } from "@hypit/temporal/algebra";
import { ArrowUpFromLine, Check as CheckIcon, CircleAlert, Download, Link2, LoaderCircle, Unlink2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { NleStudioActionObservation, NleStudioDeliveryActionObservation, NleStudioOpenProjection } from "@hypit/nle/session/protocol";
import { useNleClient } from "./api.js";
import { revealProjectPath } from "../api.js";
import { useGpuLeaseCoordinator } from "../gpu-lease-coordinator.js";
import {
  executeClientLocalDownload,
  pickLocalMp4FileHandle,
  type ClientDownloadProgress,
  type LocalSaveFileHandleLike,
} from "./client-download.js";
import { Check, NumberField, Row, SelectField, Toggle } from "./controls.js";
import { FrameRateField } from "./FrameRateField.js";
import { nleT, useNleT, type NleMessageKey } from "./i18n.js";

type ExportModality = "video" | "audio";
type ExportQuality = PictureVideoDeliveryProfile["picture"]["quality"];
type StudioVideoFormat = "mp4" | "mp4-hevc" | "mov-prores422hq" | "mov-prores4444" | "webm-vp9";
type AudioBitrateKbps = 128 | 192 | 256 | 320;

const AUDIO_SAMPLE_RATE = 48000;

const videoFormats: readonly {
  readonly value: StudioVideoFormat;
  readonly label: string;
  readonly extension: ".mp4" | ".mov" | ".webm";
  readonly supportsAlpha: boolean;
  readonly bitrateFactor?: number;
}[] = [
  { value: "mp4", label: "MP4 (H.264)", extension: ".mp4", supportsAlpha: false, bitrateFactor: 1 },
  { value: "mp4-hevc", label: "MP4 (HEVC)", extension: ".mp4", supportsAlpha: false, bitrateFactor: 0.7 },
  { value: "mov-prores422hq", label: "MOV (ProRes 422 HQ)", extension: ".mov", supportsAlpha: false },
  { value: "mov-prores4444", label: "MOV (ProRes 4444)", extension: ".mov", supportsAlpha: true },
  { value: "webm-vp9", label: "WebM (VP9)", extension: ".webm", supportsAlpha: true },
];

const audioFormats: readonly {
  readonly value: PictureAudioFormat;
  readonly label: string;
  readonly extension: ".wav" | ".flac" | ".mp3" | ".aac";
  readonly lossy: boolean;
  readonly bytesPerSample?: number;
}[] = [
  { value: "wav-16", label: "WAV (16-bit)", extension: ".wav", lossy: false, bytesPerSample: 2 },
  { value: "wav-24", label: "WAV (24-bit)", extension: ".wav", lossy: false, bytesPerSample: 3 },
  { value: "flac", label: "FLAC", extension: ".flac", lossy: false },
  { value: "mp3", label: "MP3", extension: ".mp3", lossy: true },
  { value: "aac", label: "AAC", extension: ".aac", lossy: true },
];

const audioBitrateTiers: readonly AudioBitrateKbps[] = [128, 192, 256, 320];

const bitrateTiers: readonly { readonly value: ExportQuality; readonly labelKey: NleMessageKey }[] = [
  { value: "draft", labelKey: "export.quality.draft" },
  { value: "standard", labelKey: "export.quality.standard" },
  { value: "high", labelKey: "export.quality.high" },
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

const knownExtensionPattern = /\.(?:mp4|mov|webm|wav|flac|mp3|aac)$/iu;

function stripKnownExtension(value: string): string {
  return value.trim().replace(knownExtensionPattern, "").replace(/\/+$/u, "");
}

function evenSize(value: number): number {
  return evenDimension(value);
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
    .replace(knownExtensionPattern, "")
    .replace(/^-+|-+$/gu, "");
  return cleaned || "Hypit";
}

function nextExportStem(stem: string): string {
  const trimmed = stripKnownExtension(stem);
  const match = /^(.*?)(?:-(\d+))?$/u.exec(trimmed);
  if (match === null) return `${trimmed}-2`;
  const base = match[1]!;
  const num = match[2] === undefined ? 2 : Number(match[2]) + 1;
  return `${base}-${num}`;
}

function resolveExportDestination(stemInput: string, extension: string | null): string {
  const cleaned = stripKnownExtension(stemInput);
  if (cleaned.length === 0) return "";
  const base = cleaned.includes("/") ? cleaned : `exports/${cleaned}`;
  return extension === null ? base : `${base}${extension}`;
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

function computeVideoBitrateBps(quality: ExportQuality, width: number, height: number, fps: number, factor: number): number {
  const base = computeH264TargetBitrate(quality, width, height, fps);
  return Math.max(1_000_000, Math.round(base * factor));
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
  const trimmed = stripKnownExtension(stemInput);
  if (trimmed.length === 0) return t("export.enterFilename");
  if (/[<>:"|?*\u0000-\u001f\\]/u.test(trimmed)) return t("export.invalidFilename");
  try { assertProjectRelativePath(destination); }
  catch { return t("export.pathOutsideProject"); }
}

function busDisplayName(bus: { readonly id: string; readonly name: string }, t: ReturnType<typeof useNleT>): string {
  if (bus.id === defaultNleAudioBusId && (bus.name === "" || bus.name === "Master")) {
    return t("audio.masterBus");
  }
  return bus.name;
}

export function ExportVideo({
  session,
  disabled,
  projectId,
  localFilesystem = false,
}: {
  session: NleStudioOpenProjection;
  disabled: boolean;
  projectId?: string;
  localFilesystem?: boolean;
}) {
  const t = useNleT();
  const client = useNleClient();
  const gpuLease = useGpuLeaseCoordinator();
  const [action, setAction] = useState<NleStudioDeliveryActionObservation>();
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState("");
  const [cancelSubmitting, setCancelSubmitting] = useState(false);
  const [openingFolder, setOpeningFolder] = useState(false);
  const [submittedRevision, setSubmittedRevision] = useState<string>();
  const [localDownloadBusy, setLocalDownloadBusy] = useState(false);
  const [localDownloadCancelling, setLocalDownloadCancelling] = useState(false);
  const [localDownloadProgress, setLocalDownloadProgress] = useState<ClientDownloadProgress>();
  const [localDownloadDone, setLocalDownloadDone] = useState<{ readonly filename: string; readonly bytes: number }>();
  const localDownloadAbortRef = useRef<AbortController | null>(null);

  const [modality, setModality] = useState<ExportModality>("video");
  const [compositionId, setCompositionId] = useState<string>();
  const [stemDraft, setStemDraft] = useState<string>();
  const [submittedPath, setSubmittedPath] = useState<string>();

  // Video settings
  const [videoFormat, setVideoFormat] = useState<StudioVideoFormat>("mp4");
  const [resolutionPreset, setResolutionPreset] = useState<string>("source");
  const [outputWidth, setOutputWidth] = useState<number>();
  const [outputHeight, setOutputHeight] = useState<number>();
  const [lockAspect, setLockAspect] = useState(true);
  const [outputRate, setOutputRate] = useState<TemporalRate>();
  const [quality, setQuality] = useState<ExportQuality>("standard");
  const [transparent, setTransparent] = useState(false);
  const [includeAudio, setIncludeAudio] = useState(true);

  // Audio settings
  const [audioFormat, setAudioFormat] = useState<PictureAudioFormat>("wav-16");
  const [audioBitrateKbps, setAudioBitrateKbps] = useState<AudioBitrateKbps>(192);
  const [audioChannels, setAudioChannels] = useState<1 | 2>(2);
  const [stemsEnabled, setStemsEnabled] = useState(false);
  const [selectedBuses, setSelectedBuses] = useState<readonly string[]>();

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
          const value = deliveryAction(await client.readAction(pendingHandle));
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
  }, [client, pendingHandle]);

  useEffect(() => {
    if (action?.state === "complete" && submittedRevision !== undefined && session.status.revision !== submittedRevision) {
      setAction(undefined);
      setFailure("");
    }
  }, [action?.state, submittedRevision, session.status.revision]);

  useEffect(() => () => {
    localDownloadAbortRef.current?.abort(new DOMException("Export closed.", "AbortError"));
  }, []);

  const delivery = session.delivery;
  if (delivery.state !== "available") return null;

  const renderer = delivery.defaultRenderer;
  const rendererError = renderer === undefined
    ? delivery.renderers.flatMap(option => option.state === "unavailable" ? [option.diagnostic] : []).join(" / ")
      || t("export.noEngine")
    : undefined;

  const compositions = delivery.compositions;
  const hasAnyProgramme = compositions.some(comp => comp.hasProgramme) || delivery.hasProgramme;
  const activeCompId = session.timeline.scene.composition;
  const targetComp = compositions.find(comp => comp.id === compositionId)
    ?? compositions.find(comp => comp.id === activeCompId)
    ?? compositions[0];

  const sourceWidth = targetComp?.width ?? delivery.width;
  const sourceHeight = targetComp?.height ?? delivery.height;
  const targetHasProgramme = targetComp?.hasProgramme ?? delivery.hasProgramme;
  const targetHasAudio = targetComp?.hasAudio ?? false;
  const targetBuses = targetComp?.audioBuses ?? [{ id: defaultNleAudioBusId, name: "Master" }];
  const hasCustomBuses = targetBuses.length > 1;
  const editRate = session.timeline.scene.editRate;
  const durationSec = targetComp?.durationSeconds
    ?? (session.timeline.scene.programmeEndFrame * (editRate.denominator / Math.max(1, editRate.numerator)));

  const videoSpec = videoFormats.find(item => item.value === videoFormat) ?? videoFormats[0]!;
  const audioSpec = audioFormats.find(item => item.value === audioFormat) ?? audioFormats[0]!;

  const isStems = modality === "audio" && stemsEnabled && hasCustomBuses;
  const validBusIds = new Set(targetBuses.map(bus => bus.id));
  const effectiveSelectedBuses = selectedBuses === undefined
    ? targetBuses.map(bus => bus.id)
    : selectedBuses.filter(id => validBusIds.has(id));

  const presets = buildResolutionPresets(sourceWidth, sourceHeight, t("export.source"));
  const activePreset = resolutionPreset === "custom"
    ? undefined
    : presets.find(entry => entry.id === resolutionPreset) ?? presets[0]!;
  const nativeRatio = sourceWidth / Math.max(1, sourceHeight);
  const width = resolutionPreset === "custom" ? (outputWidth ?? presets[0]!.width) : activePreset!.width;
  const height = resolutionPreset === "custom" ? (outputHeight ?? presets[0]!.height) : activePreset!.height;
  const frameRate = outputRate ?? editRate;
  const fps = frameRate.numerator / Math.max(1, frameRate.denominator);
  const supportsRawRgba = delivery.supportsRawRgba ?? (delivery.hardware?.client?.locality !== "remote");
  const effectiveAlpha = supportsRawRgba && videoSpec.supportsAlpha && transparent ? "straight" : "opaque";
  const effectiveIncludeAudio = includeAudio && targetHasAudio;

  let estimatedBytes: number | undefined;
  if (durationSec > 0) {
    if (modality === "video" && videoSpec.bitrateFactor !== undefined) {
      const videoBps = computeVideoBitrateBps(quality, width, height, fps, videoSpec.bitrateFactor);
      const audioBps = effectiveIncludeAudio ? 192_000 : 0;
      estimatedBytes = Math.round(((videoBps + audioBps) / 8) * durationSec);
    } else if (modality === "audio") {
      const streamCount = isStems ? effectiveSelectedBuses.length : 1;
      if (audioSpec.bytesPerSample !== undefined) {
        estimatedBytes = Math.round(AUDIO_SAMPLE_RATE * audioChannels * audioSpec.bytesPerSample * durationSec * streamCount);
      } else if (audioSpec.lossy) {
        estimatedBytes = Math.round(((audioBitrateKbps * 1000) / 8) * durationSec * streamCount);
      }
    }
  }

  const activeExtension = isStems ? null : (modality === "video" ? videoSpec.extension : audioSpec.extension);
  const activeStem = stemDraft ?? defaultExportStem(session.project.name);
  const destination = resolveExportDestination(activeStem, activeExtension);
  const actionCancelling = pending && (cancelSubmitting || action?.cancelling === true);
  const cancelling = actionCancelling || (localDownloadBusy && localDownloadCancelling);
  const busy = starting || pending || cancelling || localDownloadBusy;
  const canDirectDownload = modality === "video" && videoFormat === "mp4" && effectiveAlpha === "opaque"
    && typeof Worker === "function" && typeof VideoEncoder === "function";
  const nameError = stemValidationError(activeStem, destination, t);
  const rawRgbaError = modality === "video" && !supportsRawRgba && (videoFormat !== "mp4" || effectiveAlpha === "straight")
    ? t("export.remoteMp4Only")
    : undefined;
  const commonValidation = (!targetHasProgramme ? t("export.noProgramme") : undefined)
    ?? (modality === "video" && (width % 2 !== 0 || height % 2 !== 0) ? t("export.evenDimensions") : undefined);
  const localDownloadStem = stripKnownExtension(activeStem).split("/").at(-1)?.trim() ?? "";
  const directDownloadValidation = commonValidation
    ?? (localDownloadStem.length === 0 ? t("export.enterFilename") : undefined);

  const validation = rendererError
    ?? nameError
    ?? rawRgbaError
    ?? commonValidation
    ?? (modality === "audio" && !targetHasAudio ? t("export.noAudio") : undefined)
    ?? (isStems && effectiveSelectedBuses.length === 0 ? t("export.selectBus") : undefined);

  const clearCompletedReceipt = () => {
    if (!busy && action !== undefined) setAction(undefined);
    if (!busy && localDownloadDone !== undefined) setLocalDownloadDone(undefined);
  };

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
    ...(videoSpec.bitrateFactor === undefined ? {} : {
      hint: formatMbps(computeVideoBitrateBps(tier.value, width, height, fps, videoSpec.bitrateFactor)),
    }),
  }));

  const handleSelectComposition = (nextId: string) => {
    clearCompletedReceipt();
    setCompositionId(nextId);
    setResolutionPreset("source");
    setOutputWidth(undefined);
    setOutputHeight(undefined);
    setSelectedBuses(undefined);
  };

  const handleSelectResolution = (value: string) => {
    clearCompletedReceipt();
    if (value === "custom") {
      setOutputWidth(width);
      setOutputHeight(height);
      setResolutionPreset("custom");
      return;
    }
    setResolutionPreset(value);
  };

  const handleWidthCommit = (next: number) => {
    clearCompletedReceipt();
    const clamped = evenSize(next);
    setOutputWidth(clamped);
    if (lockAspect) setOutputHeight(evenSize(clamped / nativeRatio));
  };

  const handleHeightCommit = (next: number) => {
    clearCompletedReceipt();
    const clamped = evenSize(next);
    setOutputHeight(clamped);
    if (lockAspect) setOutputWidth(evenSize(clamped * nativeRatio));
  };

  const toggleBus = (busId: string) => {
    clearCompletedReceipt();
    const current = new Set(effectiveSelectedBuses);
    if (current.has(busId)) current.delete(busId);
    else current.add(busId);
    setSelectedBuses(targetBuses.map(bus => bus.id).filter(id => current.has(id)));
  };

  const begin = async () => {
    if (busy || disabled || validation !== undefined || renderer === undefined) return;
    let targetStem = activeStem;
    let targetDestination = destination;
    if (action?.state === "complete" && submittedPath !== undefined && targetDestination === submittedPath) {
      targetStem = nextExportStem(activeStem);
      targetDestination = resolveExportDestination(targetStem, activeExtension);
      setStemDraft(targetStem);
    }
    const profile: PictureDeliveryProfile = modality === "video"
      ? {
          picture: {
            width,
            height,
            frameRate,
            background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality,
            format: videoFormat,
            ...(effectiveAlpha === "straight" ? { alpha: "straight" } : {}),
          },
          ...(effectiveIncludeAudio ? { audio: { channels: 2, sampleRate: AUDIO_SAMPLE_RATE } } : {}),
        }
      : isStems
        ? {
            stems: true,
            audio: {
              sampleRate: AUDIO_SAMPLE_RATE,
              channels: audioChannels,
              format: audioFormat,
              ...(audioSpec.lossy ? { bitrateKbps: audioBitrateKbps } : {}),
            },
            buses: effectiveSelectedBuses,
          }
        : {
            audio: {
              sampleRate: AUDIO_SAMPLE_RATE,
              channels: audioChannels,
              format: audioFormat,
              ...(audioSpec.lossy ? { bitrateKbps: audioBitrateKbps } : {}),
            },
          };

    setStarting(true);
    setAction(undefined);
    setSubmittedPath(targetDestination);
    setSubmittedRevision(session.status.revision);
    setFailure("");
    try {
      setAction(deliveryAction(await client.startAction({
        kind: "delivery",
        expectedRevision: session.status.revision,
        destination: targetDestination,
        renderer,
        ...(targetComp === undefined ? {} : { composition: targetComp.id }),
        profile,
      })));
    } catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
    finally { setStarting(false); }
  };

  const stop = async () => {
    if (localDownloadBusy) {
      if (localDownloadCancelling) return;
      setLocalDownloadCancelling(true);
      localDownloadAbortRef.current?.abort(new DOMException("Cancelled by user.", "AbortError"));
      return;
    }
    if (action === undefined || actionCancelling) return;
    setCancelSubmitting(true);
    try { setAction(deliveryAction(await client.cancelAction(action.handle))); }
    catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
    finally { setCancelSubmitting(false); }
  };

  const beginLocalDownload = async () => {
    if (busy || disabled || !canDirectDownload || directDownloadValidation !== undefined) return;
    const baseName = localDownloadStem || "Hypit";
    const filename = `${baseName}.mp4`;
    let fileHandle: LocalSaveFileHandleLike | null = null;
    try {
      fileHandle = await pickLocalMp4FileHandle(filename);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      // Fall back cleanly to Blob download if save picker fails unexpectedly.
      fileHandle = null;
    }

    const controller = new AbortController();
    localDownloadAbortRef.current = controller;
    setLocalDownloadBusy(true);
    setLocalDownloadCancelling(false);
    setLocalDownloadDone(undefined);
    setLocalDownloadProgress({ phase: "prepare", completedFrames: 0, totalFrames: 0 });
    setAction(undefined);
    setFailure("");
    const releaseGpuLease = await gpuLease.acquireLocalExportGpuLease("Local browser video export.");
    let sessionId: string | undefined;
    try {
      const profile: PictureVideoDeliveryProfile = {
        picture: {
          width,
          height,
          frameRate,
          background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
          quality,
          format: "mp4",
        },
        ...(effectiveIncludeAudio ? { audio: { channels: 2, sampleRate: AUDIO_SAMPLE_RATE } } : {}),
      };
      const activeClientId = gpuLease.getActiveBridgeClientId();
      const plan = await client.prepareClientDownload({
        expectedRevision: session.status.revision,
        profile,
        ...(targetComp === undefined ? {} : { composition: targetComp.id }),
        ...(activeClientId === undefined ? {} : { clientId: activeClientId }),
      }, controller.signal);
      controller.signal.throwIfAborted();
      sessionId = plan.sessionId;
      const result = await executeClientLocalDownload({
        plan,
        fileHandle,
        filename,
        onProgress: setLocalDownloadProgress,
        signal: controller.signal,
      });
      setLocalDownloadDone({ filename: fileHandle?.name || filename, bytes: result.bytesWritten });
    } catch (error) {
      if (!(controller.signal.aborted && error instanceof DOMException && error.name === "AbortError")) {
        setFailure(error instanceof Error ? error.message : String(error));
      }
    } finally {
      releaseGpuLease();
      if (sessionId !== undefined) void client.releaseClientDownload(sessionId);
      localDownloadAbortRef.current = null;
      setLocalDownloadBusy(false);
      setLocalDownloadCancelling(false);
      setLocalDownloadProgress(undefined);
    }
  };

  const canRevealFolder = localFilesystem && projectId !== undefined;
  const openOutputFolder = async () => {
    if (!canRevealFolder || projectId === undefined || openingFolder) return;
    const revealTarget = completedStems?.[0]?.path ?? submittedPath;
    setOpeningFolder(true);
    setFailure("");
    try { await revealProjectPath(projectId, revealTarget); }
    catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
    finally { setOpeningFolder(false); }
  };

  const progress = action?.state === "running" ? action.progress : undefined;
  const visual = localDownloadBusy && localDownloadProgress?.phase === "visual" && localDownloadProgress.totalFrames > 0
    ? { completedFrames: localDownloadProgress.completedFrames, totalFrames: localDownloadProgress.totalFrames }
    : progress?.phase === "visual" ? progress : undefined;
  const stageLabel = cancelling
    ? t("export.cancelling")
    : localDownloadBusy
      ? (localDownloadProgress?.phase === "visual"
          ? t("export.phase.rendering")
          : localDownloadProgress?.phase === "mux"
            ? t("export.phase.mux")
            : t("export.phase.preparing"))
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
  const completedStems = action?.state === "complete" ? action.result.stems : undefined;
  const hasCompletedStems = completedStems !== undefined && completedStems.length > 0;
  const statusTone = alertMessage
    ? "error"
    : !busy && (action?.state === "complete" || localDownloadDone !== undefined)
      ? "complete"
      : undefined;

  return <Dialog.Root>
    <Dialog.Trigger className="button primary nle-export-trigger" disabled={!action && !starting && (disabled || !hasAnyProgramme)}>
      <ArrowUpFromLine size={13} strokeWidth={1.9} aria-hidden="true"/><span>{t("export.button")}</span>
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="studio-dialog-backdrop"/>
      <Dialog.Popup className="studio-dialog nle-editor-dialog nle-export-dialog" initialFocus={false}>
        <Dialog.Title>{t("export.title")}</Dialog.Title>
        <form onSubmit={event => { event.preventDefault(); void begin(); }}>
          <div className="nle-export-modality" role="group" aria-label={t("export.modeAria")}>
            <button type="button" aria-pressed={modality === "video"} disabled={busy}
              onClick={() => { clearCompletedReceipt(); setModality("video"); }}>
              {t("export.mode.video")}
            </button>
            <button type="button" aria-pressed={modality === "audio"} disabled={busy}
              onClick={() => { clearCompletedReceipt(); setModality("audio"); }}>
              {t("export.mode.audio")}
            </button>
          </div>
          <div className="nle-export-fields">
            <Row label={isStems ? t("export.folder") : t("export.filename")}>
              <div className="nle-export-filename" data-invalid={nameError !== undefined || undefined} title={destination || undefined}>
                {!activeStem.includes("/") && <span className="nle-export-filename-affix" aria-hidden="true">exports/</span>}
                <input className="nle-export-filename-input" aria-label={t("export.filenameAria")}
                  aria-invalid={nameError !== undefined} spellCheck={false}
                  value={activeStem} disabled={busy} onChange={event => { clearCompletedReceipt(); setStemDraft(event.target.value); }}/>
                <span className="nle-export-filename-affix" aria-hidden="true">{activeExtension ?? "/"}</span>
              </div>
            </Row>
            {compositions.length > 1 && targetComp !== undefined && (
              <Row label={t("export.composition")}>
                <SelectField label={t("export.compositionAria")} value={targetComp.id} size="long" disabled={busy}
                  options={compositions.map(comp => ({ value: comp.id, label: comp.name }))}
                  onChange={handleSelectComposition}/>
              </Row>
            )}
            {modality === "video" ? (
              <>
                <Row label={t("export.format")}>
                  <SelectField label={t("export.formatAria")} value={videoFormat} size="long" disabled={busy}
                    options={videoFormats.map(item => {
                      const blockedRemote = !supportsRawRgba && item.value !== "mp4";
                      return {
                        value: item.value,
                        label: item.label,
                        ...(blockedRemote ? { disabled: true, title: t("export.remoteMp4Only") } : {}),
                      };
                    })}
                    onChange={value => {
                      const next = videoFormats.find(item => item.value === value);
                      if (next !== undefined && (supportsRawRgba || next.value === "mp4")) {
                        clearCompletedReceipt();
                        setVideoFormat(next.value);
                      }
                    }}/>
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
                    onChange={rate => { clearCompletedReceipt(); setOutputRate(rate); }}/>
                </Row>
                <Row label={t("export.quality")}>
                  <SelectField label={t("export.qualityAria")} value={quality} options={bitrateOptions}
                    size="long" showHintInTrigger={videoSpec.bitrateFactor !== undefined} disabled={busy} onChange={value => {
                      const selected = bitrateTiers.find(option => option.value === value);
                      if (selected !== undefined) { clearCompletedReceipt(); setQuality(selected.value); }
                    }}/>
                </Row>
                {videoSpec.supportsAlpha && supportsRawRgba && (
                  <Row label={t("export.alpha")}>
                    <Toggle checked={transparent} disabled={busy} label={t("export.alpha")}
                      onChange={value => { clearCompletedReceipt(); setTransparent(value); }}/>
                  </Row>
                )}
                {targetHasAudio && (
                  <Row label={t("export.includeAudio")}>
                    <Toggle checked={includeAudio} disabled={busy} label={t("export.includeAudio")}
                      onChange={value => { clearCompletedReceipt(); setIncludeAudio(value); }}/>
                  </Row>
                )}
              </>
            ) : (
              <>
                <Row label={t("export.format")}>
                  <SelectField label={t("export.formatAria")} value={audioFormat} size="long" disabled={busy}
                    options={audioFormats.map(item => ({ value: item.value, label: item.label }))}
                    onChange={value => {
                      const next = audioFormats.find(item => item.value === value);
                      if (next !== undefined) { clearCompletedReceipt(); setAudioFormat(next.value); }
                    }}/>
                </Row>
                {audioSpec.lossy && (
                  <Row label={t("export.bitrate")}>
                    <SelectField label={t("export.bitrateAria")} value={String(audioBitrateKbps)} size="long" disabled={busy}
                      options={audioBitrateTiers.map(kbps => ({ value: String(kbps), label: `${kbps} kbps` }))}
                      onChange={value => {
                        const parsed = Number(value) as AudioBitrateKbps;
                        if (audioBitrateTiers.includes(parsed)) { clearCompletedReceipt(); setAudioBitrateKbps(parsed); }
                      }}/>
                  </Row>
                )}
                <Row label={t("export.channels")}>
                  <SelectField label={t("export.channelsAria")} value={String(audioChannels)} size="long" disabled={busy}
                    options={[
                      { value: "2", label: t("export.channels.stereo") },
                      { value: "1", label: t("export.channels.mono") },
                    ]}
                    onChange={value => {
                      clearCompletedReceipt();
                      setAudioChannels(value === "1" ? 1 : 2);
                    }}/>
                </Row>
                {hasCustomBuses && (
                  <Row label={t("export.stems")}>
                    <Toggle checked={stemsEnabled} disabled={busy} label={t("export.stems")}
                      onChange={value => { clearCompletedReceipt(); setStemsEnabled(value); }}/>
                  </Row>
                )}
                {isStems && (
                  <Row label={t("export.stemsBuses")}>
                    <div className="nle-export-bus-list" role="group" aria-label={t("export.stemsBuses")}>
                      {targetBuses.map(bus => {
                        const name = busDisplayName(bus, t);
                        const checked = effectiveSelectedBuses.includes(bus.id);
                        return <div key={bus.id} className="nle-export-bus-item">
                          <Check checked={checked} disabled={busy} label={name} onChange={() => toggleBus(bus.id)}/>
                          <span onClick={() => { if (!busy) toggleBus(bus.id); }}>{name}</span>
                        </div>;
                      })}
                    </div>
                  </Row>
                )}
              </>
            )}
          </div>
          <div className="nle-export-status" data-tone={statusTone}>
            {alertMessage ? (
              <div className="nle-export-status-row">
                <CircleAlert size={14} className="nle-export-status-icon is-error" aria-hidden="true"/>
                <p className="nle-export-alert" role="alert" title={alertMessage}>{alertMessage}</p>
              </div>
            ) : (starting || pending || localDownloadBusy) ? (
              <div className="nle-export-progress">
                <div className="nle-export-progress-label">
                  <span className="nle-export-progress-stage">
                    {visual === undefined && <LoaderCircle size={13} className="nle-spin" aria-hidden="true"/>}
                    <p role="status">{stageLabel}</p>
                  </span>
                  {progressLabel && <span aria-hidden="true">{progressLabel}</span>}
                </div>
                {visual && <progress aria-label={t("export.progressAria")}
                  aria-valuetext={progressLabel}
                  value={visual.completedFrames} max={visual.totalFrames}/>}
              </div>
            ) : localDownloadDone !== undefined ? (
              <div className="nle-export-complete-block">
                <div className="nle-export-status-row">
                  <CheckIcon size={14} className="nle-export-status-icon is-success" aria-hidden="true"/>
                  <p className="nle-export-complete" role="status" title={localDownloadDone.filename}>
                    {t("export.download")}: <code>{localDownloadDone.filename}</code> ({formatBytes(localDownloadDone.bytes)})
                  </p>
                </div>
              </div>
            ) : action?.state === "cancelled" ? (
              <p className="nle-export-note" role="status">{t("export.cancelled")}</p>
            ) : action?.state === "complete" ? (
              <div className="nle-export-complete-block">
                <div className="nle-export-status-row">
                  <CheckIcon size={14} className="nle-export-status-icon is-success" aria-hidden="true"/>
                  <p className="nle-export-complete" role="status" title={submittedPath}>
                    {t("export.savedTo")}<code>{submittedPath}</code>
                  </p>
                </div>
                {hasCompletedStems && (
                  <ul className="nle-export-stems-result">
                    {completedStems.map(stem => {
                      const label = busDisplayName({ id: stem.bus, name: stem.name }, t);
                      return <li key={stem.bus} className="nle-export-stem-row">
                        <span className="nle-export-stem-name" title={stem.path}>{label}</span>
                        <span className="nle-export-stem-size">{formatBytes(stem.size)}</span>
                        <a className="button nle-export-stem-download" href={client.resolveUrl(stem.resource)}
                          download={stem.path.split("/").at(-1)}>
                          <Download size={12} aria-hidden="true"/>
                          <span>{t("export.download")}</span>
                        </a>
                      </li>;
                    })}
                  </ul>
                )}
              </div>
            ) : (
              <div className="nle-export-summary">
                <span className="nle-export-summary-spec">
                  {modality === "video" ? (
                    <>
                      <span>{width}×{height}</span>
                      <span>{fpsText} fps</span>
                      {effectiveAlpha === "straight" && <span>Alpha</span>}
                      {durationSec > 0 && <span>{formatDuration(durationSec)}</span>}
                    </>
                  ) : (
                    <>
                      <span>{audioSpec.label}</span>
                      <span>{audioChannels === 1 ? t("export.channels.mono") : t("export.channels.stereo")}</span>
                      {isStems && <span>{t("export.stemsCount", { count: effectiveSelectedBuses.length })}</span>}
                      {durationSec > 0 && <span>{formatDuration(durationSec)}</span>}
                    </>
                  )}
                </span>
                {estimatedBytes !== undefined && (
                  <span className="nle-export-summary-size">{t("export.estimatedSize", { size: formatBytes(estimatedBytes) })}</span>
                )}
              </div>
            )}
          </div>
          <footer className="nle-export-footer">
            <div className="nle-export-footer-actions">
              <Dialog.Close className="button">{t("common.close")}</Dialog.Close>
              {(pending || localDownloadBusy) ? <button type="button" className="button" disabled={cancelling} onClick={() => void stop()}>{t("export.cancel")}</button>
                : <>
                  {action?.state === "complete" && !hasCompletedStems && (
                    <a className="button" href={client.resolveUrl(action.result.resource)}
                      download={submittedPath?.split("/").at(-1)}>{t("export.download")}</a>
                  )}
                  {canDirectDownload && action?.state !== "complete" && (
                    <button
                      type="button"
                      className="button"
                      disabled={busy || disabled || directDownloadValidation !== undefined}
                      onClick={() => void beginLocalDownload()}
                    >
                      <Download size={12} aria-hidden="true"/>
                      <span>{t("export.download")}</span>
                    </button>
                  )}
                  {action?.state === "complete" && canRevealFolder ? (
                    <button type="button" className="button primary" disabled={openingFolder} onClick={() => void openOutputFolder()}>
                      {t("export.openFolder")}
                    </button>
                  ) : (
                    <button type="submit" className="button primary" disabled={busy || disabled || validation !== undefined}>
                      {action?.state === "complete" ? t("export.again") : t("export.start")}
                    </button>
                  )}
                </>}
            </div>
          </footer>
        </form>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}
