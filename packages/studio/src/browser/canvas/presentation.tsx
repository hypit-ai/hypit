import { useEffect, useState } from "react";
import { AudioLines, Box, Image, Video } from "lucide-react";
import type { CanvasNode, CanvasSelection } from "@hypit/canvas";
import type { CanvasModel, CanvasPreviewRequest } from "@hypit/canvas/session/protocol";
import { preview } from "./session.js";
import { t } from "./ui.js";
import { filename, type Catalog } from "./wiring.js";

export const categories = [
  { id: "image", icon: Image, label: t("Image", "图片") },
  { id: "video", icon: Video, label: t("Video", "视频") },
  { id: "audio", icon: AudioLines, label: t("Audio", "音频") },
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

const labels: Record<string, string> = {
  image: "图片", video: "视频", audio: "音频", media: "素材",
  queued: "排队中", submitting: "提交中", running: "生成中", collecting: "收集结果", received: "保存结果",
  complete: "已完成", empty: "没有可用产物", failed: "生成失败", cancelled: "已取消", unconfirmed: "待确认", unavailable: "暂不可用",
};

export function fieldLabel(name: string) {
  return t("", labels[name] ?? "") || name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]/g, " ")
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

export function MediaPreview({ resource, title, controls = false, className, onAspect }: {
  resource: { url: string; mediaType: string }; title: string; controls?: boolean; className?: string;
  onAspect?: (aspect: number) => void;
}) {
  return resource.mediaType.startsWith("image/") ? <img className={className} src={resource.url} alt={title} draggable={false}
    onLoad={event => {
      const img = event.currentTarget;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) onAspect?.(img.naturalWidth / img.naturalHeight);
    }}/>
    : resource.mediaType.startsWith("audio/") ? <audio className={`nodrag nowheel ${className ?? ""}`} src={resource.url} controls preload="metadata"/>
    : <video className={`nodrag ${className ?? ""}`} src={resource.url} controls={controls} muted={!controls} preload="metadata" playsInline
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
