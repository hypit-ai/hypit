import { AudioLines, Box, Image, Mic, Music, Video } from "lucide-react";
import type { CanvasNode, CanvasSelection } from "@hypit/canvas";
import {
  filename,
  type CanvasAudioWaveformRef,
  type CanvasBoardCatalog as Catalog,
  type CanvasResolvedMedia,
  type CardIconKind,
} from "@hypit/canvas/board";
import type { CanvasModel } from "@hypit/canvas/session/protocol";
import { canvasT, type CanvasMessageKey } from "./i18n.js";
import { assetMediaUrl, canvasOutputUrl, useCanvasSession, useCanvasSessionClient } from "./session.js";

export const categories = [
  { id: "image", icon: Image, get label() { return canvasT("media.image"); } },
  { id: "video", icon: Video, get label() { return canvasT("media.video"); } },
  { id: "audio", icon: AudioLines, get label() { return canvasT("media.audio"); } },
] as const;

export type Category = typeof categories[number]["id"];

const protocolOrder: Readonly<Record<string, number>> = {
  "image-generation.v1": 0,
  "video-generation.v1": 1,
  "speech-generation.v1": 2,
  "music-generation.v1": 3,
  "sound-effect.v1": 4,
};

export function protocolRank(protocol?: string): number {
  return protocol !== undefined && Object.hasOwn(protocolOrder, protocol) ? protocolOrder[protocol]! : 99;
}

export function sortModelsByProtocol<T extends { readonly protocol: string }>(models: readonly T[]): T[] {
  return [...models].sort((first, second) => protocolRank(first.protocol) - protocolRank(second.protocol));
}

export function protocolIcon(protocol?: string) {
  switch (protocol) {
    case "image-generation.v1": return Image;
    case "video-generation.v1": return Video;
    case "speech-generation.v1": return Mic;
    case "music-generation.v1": return Music;
    case "sound-effect.v1": return AudioLines;
    default: return undefined;
  }
}

export function protocolTag(protocol?: string): string | undefined {
  switch (protocol) {
    case "speech-generation.v1": return canvasT("protocol.speech");
    case "music-generation.v1": return canvasT("protocol.music");
    case "sound-effect.v1": return canvasT("protocol.soundEffect");
    default: return undefined;
  }
}

export function modelIcon(model?: CanvasModel) {
  return protocolIcon(model?.protocol) ?? modelCategory(model)?.icon ?? Box;
}

export function modelCategory(model?: CanvasModel) {
  return categories.find(category => model?.media === category.id);
}

export function cardIcon(node: CanvasNode, catalog: Catalog) {
  if ("recipe" in node) {
    const model = catalog.models.find(item => item.id === node.recipe.model);
    return protocolIcon(model?.protocol) ?? categories.find(category => category.id === node.media)?.icon ?? Box;
  }
  const item = catalog.media.entries.find(entry => entry.reference.path === node.media.path);
  return categories.find(category => item?.state === "available" && item.mediaType.startsWith(category.id + "/"))?.icon ?? Box;
}

export function cardIconKind(node: CanvasNode, catalog: Catalog): CardIconKind {
  if ("recipe" in node) {
    const model = catalog.models.find(item => item.id === node.recipe.model);
    if (model?.protocol === "speech-generation.v1") return "mic";
    if (model?.protocol === "music-generation.v1") return "music";
    if (node.media === "image" || node.media === "video" || node.media === "audio") return node.media;
    return "box";
  }
  const item = catalog.media.entries.find(entry => entry.reference.path === node.media.path);
  if (item?.state === "available") {
    if (item.mediaType.startsWith("image/")) return "image";
    if (item.mediaType.startsWith("video/")) return "video";
    if (item.mediaType.startsWith("audio/")) return "audio";
  }
  return "box";
}

const labelKeys: Readonly<Record<string, CanvasMessageKey>> = {
  image: "media.image",
  video: "media.video",
  audio: "media.audio",
  media: "media.asset",
  queued: "phase.queued",
  submitting: "phase.submitting",
  running: "phase.running",
  collecting: "phase.collecting",
  received: "phase.received",
  complete: "phase.complete",
  empty: "phase.empty",
  failed: "phase.failed",
  cancelled: "phase.cancelled",
  unconfirmed: "phase.unconfirmed",
  unavailable: "phase.unavailable",
};

export function fieldLabel(name: string) {
  const key = Object.hasOwn(labelKeys, name) ? labelKeys[name] : undefined;
  if (key !== undefined) return canvasT(key);
  return name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]/g, " ")
    .replace(/^\w/, letter => letter.toUpperCase());
}

export { filename as mediaName };

export type CanvasAudioWaveformSource = CanvasAudioWaveformRef;
export type ResolvedCanvasMedia = CanvasResolvedMedia;

export function mediaAssetVersion(entry: Catalog["media"]["entries"][number] | undefined): string | undefined {
  if (entry === undefined || entry.state !== "available") return undefined;
  return entry.family !== undefined
    ? (entry.picture?.version ?? entry.audioVersion)
    : entry.version;
}

export function resolveMediaAssetPreview(
  projectId: string,
  path: string,
  catalog: Catalog | undefined,
): ResolvedCanvasMedia | undefined {
  const entry = catalog?.media.entries.find(item => item.reference.path === path);
  if (entry === undefined || entry.state !== "available") return undefined;
  const version = mediaAssetVersion(entry);
  const duration = entry.family !== undefined ? entry.duration : undefined;
  const durationSeconds = duration === undefined ? undefined
    : Number(duration.ticks) * duration.timeBase.numerator / duration.timeBase.denominator;
  const validDuration = durationSeconds !== undefined && Number.isFinite(durationSeconds) && durationSeconds > 0
    ? durationSeconds
    : undefined;
  const waveformSource: CanvasAudioWaveformSource | undefined = catalog?.derivedViews
    && entry.family !== undefined
    && entry.audio
    && validDuration !== undefined
    ? {
      projectId,
      media: path,
      generation: catalog.media.generation,
      ...(entry.audioVersion === undefined ? {} : { version: entry.audioVersion }),
      durationSeconds: validDuration,
    }
    : undefined;
  return {
    posterUrl: assetMediaUrl(projectId, { path, version, variant: "poster" }),
    originalUrl: assetMediaUrl(projectId, { path, version, variant: "original" }),
    mediaType: entry.mediaType,
    ...(validDuration !== undefined ? { durationSeconds: validDuration } : {}),
    ...(waveformSource !== undefined ? { waveformSource } : {}),
  };
}

export function resolveOutputPreview(
  projectId: string,
  nodeId: string,
  selection: CanvasSelection,
  mediaTypeHint: string,
): ResolvedCanvasMedia {
  return {
    posterUrl: canvasOutputUrl(projectId, { node: nodeId, selection, variant: "poster" }),
    originalUrl: canvasOutputUrl(projectId, { node: nodeId, selection, variant: "original" }),
    mediaType: mediaTypeHint,
  };
}

export function resolveNodePreview(
  projectId: string,
  node: CanvasNode,
  catalog: Catalog | undefined,
  selection?: CanvasSelection,
  mediaTypeHint?: string,
): ResolvedCanvasMedia | undefined {
  if (!("recipe" in node)) return resolveMediaAssetPreview(projectId, node.media.path, catalog);
  if (selection === undefined) return undefined;
  return resolveOutputPreview(projectId, node.id, selection, mediaTypeHint ?? `${node.media}/*`);
}

export function MediaPreview({ resource, title, className, onAspect, onError }: {
  resource: { url: string; mediaType: string }; title: string; className?: string;
  onAspect?: (aspect: number) => void;
  onError?: () => void;
}) {
  return resource.mediaType.startsWith("audio/")
    ? <AudioLines size={18} aria-hidden="true"/>
    : <img className={className} src={resource.url} alt={title} draggable={false} decoding="async"
        onLoad={event => {
          const img = event.currentTarget;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) onAspect?.(img.naturalWidth / img.naturalHeight);
        }}
        onError={onError}/>;
}

export function MediaThumbnail({ path, title }: { path: string; title: string }) {
  const session = useCanvasSessionClient();
  const { catalog } = useCanvasSession();
  const resolved = resolveMediaAssetPreview(session.projectId, path, catalog);
  return <span className="reference-thumbnail">
    {resolved === undefined ? <Image size={17}/>
      : resolved.mediaType.startsWith("audio/") ? <AudioLines size={17}/>
      : <img src={resolved.posterUrl} alt={title} draggable={false} decoding="async"/>}
  </span>;
}
