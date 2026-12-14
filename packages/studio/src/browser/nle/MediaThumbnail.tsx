import { exactTemporalZero } from "@hypit/temporal/algebra";
import { AudioLines, Box, FileCode, Film, Images, Palette, Sparkles, Type } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { NleStudioMediaEntry } from "@hypit/nle/session/protocol";
import { SourceWaveform } from "./SourceWaveform.js";
import { SourceFilmstrip } from "./SourceFilmstrip.js";
import { resolveStudioUrl } from "./api.js";
import { mediaSeconds, sampleTime } from "../shared/source-preview.js";

const firstFrameAt = () => exactTemporalZero();

function FittedMediaPicture({ resource, video }: { readonly resource: string; readonly video: boolean }) {
  const [aspect, setAspect] = useState<number>();
  const ready = (width: number, height: number) => {
    if (width > 0 && height > 0) setAspect(width / height);
  };
  const frame = aspect === undefined ? {} : {
    className: "studio-thumbnail-picture",
    style: { "--studio-thumbnail-aspect": aspect } as CSSProperties,
  };
  const resolved = resolveStudioUrl(resource);
  return video ? <video {...frame} src={resolved} muted playsInline preload="metadata"
    onLoadedData={({ currentTarget }) => ready(currentTarget.videoWidth, currentTarget.videoHeight)}/>
    : <img {...frame} src={resolved} alt="" draggable={false}
      onLoad={({ currentTarget }) => ready(currentTarget.naturalWidth, currentTarget.naturalHeight)}/>;
}

export function MediaThumbnail({ entry, mediaGeneration, strip = false, children }: {
  readonly entry: NleStudioMediaEntry;
  readonly mediaGeneration?: number | undefined;
  readonly strip?: boolean;
  readonly children?: ReactNode;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [everVisible, setEverVisible] = useState(false);
  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    const observer = new IntersectionObserver(entries => {
      const intersecting = entries.at(-1)?.isIntersecting ?? false;
      setVisible(intersecting);
      if (intersecting) setEverVisible(true);
    }, { rootMargin: "240px" });
    observer.observe(element); return () => observer.disconnect();
  }, []);
  const audio = entry.pictureKind === undefined && entry.kind === "audio";
  const { id, state, duration, pictureKind } = entry;
  const seconds = duration === undefined ? 0 : mediaSeconds(duration);
  const sourceAt = useCallback((pixels: number, width: number) => sampleTime(seconds * pixels / width), [seconds]);
  const pictureSource = useMemo(() => ({
    media: state === "available" ? id : undefined,
    generation: mediaGeneration,
    version: entry.pictureVersion,
  }), [entry.pictureVersion, id, mediaGeneration, state]);
  const audioSource = useMemo(() => ({
    media: state === "available" && duration !== undefined ? id : undefined,
    generation: mediaGeneration,
    version: entry.audioVersion,
  }), [duration, entry.audioVersion, id, mediaGeneration, state]);
  const fallbackPictureResource = everVisible && pictureKind !== undefined ? entry.resource : undefined;
  const fallback = audio ? <AudioLines size={24}/>
    : entry.kind === "lut" ? <Palette size={24}/>
    : entry.kind === "font" ? <Type size={24}/>
    : entry.kind === "lottie" ? <Sparkles size={24}/>
    : entry.kind === "model-3d" ? <Box size={24}/>
    : entry.kind === "data" ? <FileCode size={24}/>
    : entry.mediaType?.startsWith("image/") ? <Images size={24}/> : <Film size={24}/>;
  return <span ref={host} className="library-thumbnail studio-library-thumbnail">
    {audio ? <SourceWaveform source={audioSource} duration={seconds} active={visible} placeholder={fallback}/>
      : pictureKind !== undefined && mediaGeneration !== undefined
        ? (strip
          ? <SourceFilmstrip source={pictureSource} active={visible} sourceAt={sourceAt} timed={pictureKind === "signal"}
              firstPicture={visible ? "visible" : "nearby"} className="library-filmstrip" tileRatio={3 / 4} placeholder={fallback}/>
          : <SourceFilmstrip source={pictureSource} active={visible} sourceAt={firstFrameAt} timed={false}
              fit="contain" backdrop="checker" firstPicture={visible ? "visible" : "nearby"}
              className="library-filmstrip" tileRatio="fill" placeholder={fallback}/>)
      : fallbackPictureResource && (entry.mediaType?.startsWith("image/") || entry.mediaType?.startsWith("video/"))
        ? <FittedMediaPicture key={fallbackPictureResource} resource={fallbackPictureResource} video={entry.mediaType.startsWith("video/")}/>
      : fallback}
    {children}
  </span>;
}
