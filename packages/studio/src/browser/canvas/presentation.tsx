import { AudioLines, Box, Image, Video } from "lucide-react";
import type { CanvasNode, CanvasSelection } from "@hypit/canvas";
import type { CanvasModel } from "@hypit/canvas/session/protocol";
import { canvasT, type CanvasMessageKey } from "./i18n.js";
import { canvasMediaUrl, useCanvasSession } from "./session.js";
import { filename, type CanvasNodeShape, type Catalog } from "./wiring.js";

export const categories = [
  { id: "image", icon: Image, get label() { return canvasT("media.image"); } },
  { id: "video", icon: Video, get label() { return canvasT("media.video"); } },
  { id: "audio", icon: AudioLines, get label() { return canvasT("media.audio"); } },
] as const;

export type Category = typeof categories[number]["id"];

export function modelCategory(model?: CanvasModel) {
  return categories.find(category => model?.media === category.id);
}

export function cardIcon(node: CanvasNodeShape, catalog: Catalog) {
  if ("recipe" in node) return categories.find(category => category.id === node.media)?.icon ?? Box;
  const item = catalog.media.entries.find(entry => entry.reference.path === node.media.path);
  return categories.find(category => item?.state === "available" && item.mediaType.startsWith(category.id + "/"))?.icon ?? Box;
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

export type ResolvedCanvasMedia = {
  readonly posterUrl: string;
  readonly originalUrl: string;
  readonly mediaType: string;
  readonly durationSeconds?: number;
};

export function mediaAssetVersion(entry: Catalog["media"]["entries"][number] | undefined): string | undefined {
  if (entry === undefined || entry.state !== "available") return undefined;
  return entry.family !== undefined
    ? (entry.picture?.version ?? entry.audioVersion)
    : entry.version;
}

export function resolveMediaAssetPreview(
  path: string,
  catalog: Catalog | undefined,
): ResolvedCanvasMedia | undefined {
  const entry = catalog?.media.entries.find(item => item.reference.path === path);
  if (entry === undefined || entry.state !== "available") return undefined;
  const version = mediaAssetVersion(entry);
  const duration = entry.family !== undefined ? entry.duration : undefined;
  const durationSeconds = duration === undefined ? undefined
    : Number(duration.ticks) * duration.timeBase.numerator / duration.timeBase.denominator;
  return {
    posterUrl: canvasMediaUrl({ kind: "media", path, version, variant: "poster" }),
    originalUrl: canvasMediaUrl({ kind: "media", path, version, variant: "original" }),
    mediaType: entry.mediaType,
    ...(durationSeconds !== undefined && Number.isFinite(durationSeconds) && durationSeconds > 0 ? { durationSeconds } : {}),
  };
}

export function resolveOutputPreview(
  nodeId: string,
  selection: CanvasSelection,
  mediaTypeHint: string,
): ResolvedCanvasMedia {
  return {
    posterUrl: canvasMediaUrl({ kind: "output", node: nodeId, selection, variant: "poster" }),
    originalUrl: canvasMediaUrl({ kind: "output", node: nodeId, selection, variant: "original" }),
    mediaType: mediaTypeHint,
  };
}

export function resolveNodePreview(
  node: CanvasNode,
  catalog: Catalog | undefined,
  selection?: CanvasSelection,
  mediaTypeHint?: string,
): ResolvedCanvasMedia | undefined {
  if (!("recipe" in node)) return resolveMediaAssetPreview(node.media.path, catalog);
  if (selection === undefined) return undefined;
  return resolveOutputPreview(node.id, selection, mediaTypeHint ?? `${node.media}/*`);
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
  const { catalog } = useCanvasSession();
  const resolved = resolveMediaAssetPreview(path, catalog);
  return <span className="reference-thumbnail">
    {resolved === undefined ? <Image size={17}/>
      : resolved.mediaType.startsWith("audio/") ? <AudioLines size={17}/>
      : <img src={resolved.posterUrl} alt={title} draggable={false} decoding="async"/>}
  </span>;
}
