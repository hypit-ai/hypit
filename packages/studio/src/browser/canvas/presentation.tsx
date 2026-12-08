import { useEffect, useState } from "react";
import { AudioLines, Box, Image, Video } from "lucide-react";
import type { CanvasNode, CanvasSelection } from "@hypit/canvas";
import type { CanvasModel, CanvasPreviewRequest } from "@hypit/canvas/session/protocol";
import { canvasT, type CanvasMessageKey } from "./i18n.js";
import { preview } from "./session.js";
import { filename, type Catalog } from "./wiring.js";

export const categories = [
  { id: "image", icon: Image, get label() { return canvasT("media.image"); } },
  { id: "video", icon: Video, get label() { return canvasT("media.video"); } },
  { id: "audio", icon: AudioLines, get label() { return canvasT("media.audio"); } },
] as const;

export type Category = typeof categories[number]["id"];

export function modelCategory(model?: CanvasModel) {
  return categories.find(category => model?.media === category.id);
}

export function cardIcon(node: CanvasNode, catalog: Catalog) {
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

export function usePreview(node: string, selection?: CanvasSelection, enabled = true, identity = "") {
  return useResourcePreview(node ? { node, ...(selection ? { selection } : {}) } : undefined, enabled, identity);
}

function useResourcePreview(input: CanvasPreviewRequest | undefined, enabled: boolean, identity = "") {
  const [resource, setResource] = useState<{ url: string; mediaType: string }>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const key = JSON.stringify(input);
  useEffect(() => {
    setResource(undefined); setError("");
    if (!enabled || !input) { setLoading(false); return; }
    let active = true;
    setLoading(true);
    void preview(input)
      .then(value => { if (active) { setResource(value); setLoading(false); } })
      .catch(failure => { if (active) { setError(failure.message); setLoading(false); } });
    return () => { active = false; };
  }, [key, enabled, identity]);
  return { resource, error, loading };
}

export function MediaPreview({ resource, title, className, onAspect }: {
  resource: { url: string; mediaType: string }; title: string; className?: string;
  onAspect?: (aspect: number) => void;
}) {
  return resource.mediaType.startsWith("image/") ? <img className={className} src={resource.url} alt={title} draggable={false}
    onLoad={event => {
      const img = event.currentTarget;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) onAspect?.(img.naturalWidth / img.naturalHeight);
    }}/>
    : resource.mediaType.startsWith("audio/") ? <AudioLines size={18} aria-hidden="true"/>
    : <video className={`nodrag ${className ?? ""}`} src={resource.url} muted preload="metadata" playsInline
      onLoadedMetadata={event => {
        const video = event.currentTarget;
        if (video.videoWidth > 0 && video.videoHeight > 0) onAspect?.(video.videoWidth / video.videoHeight);
      }}/>;
}

export function MediaThumbnail({ path, title }: { path: string; title: string }) {
  const { resource } = useResourcePreview({ media: { path } }, true);
  return <span className="reference-thumbnail">
    {resource?.mediaType.startsWith("image/") ? <img src={resource.url} alt={title} draggable={false}/>
      : resource?.mediaType.startsWith("video/") ? <video src={resource.url} muted preload="metadata"/>
      : resource?.mediaType.startsWith("audio/") ? <AudioLines size={17}/> : <Image size={17}/>}
  </span>;
}
