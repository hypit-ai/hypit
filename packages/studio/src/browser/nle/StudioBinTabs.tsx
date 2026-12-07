import { ChevronsLeft, ChevronsRight } from "lucide-react";
import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { IconButton } from "./common.js";
import { studioIcons } from "./studio-icons.js";

const arrowRevealDistance = 24;

const tabClusters = [
  [
    { id: "assets", zh: "素材", en: "Media", Icon: studioIcons.assets },
    { id: "audio", zh: "音频", en: "Audio", Icon: studioIcons.audio },
  ],
  [
    { id: "text", zh: "文本", en: "Text", Icon: studioIcons.text },
    { id: "subtitle", zh: "字幕", en: "Captions", Icon: studioIcons.subtitle },
    { id: "sticker", zh: "贴纸", en: "Stickers", Icon: studioIcons.sticker },
    { id: "shape", zh: "形状", en: "Shapes", Icon: studioIcons.shape },
    { id: "component", zh: "组件", en: "Components", Icon: studioIcons.component },
  ],
  [
    { id: "filter", zh: "滤镜", en: "Filters", Icon: studioIcons.filter },
    { id: "adjustment", zh: "调节", en: "Adjustments", Icon: studioIcons.adjustment },
    { id: "effect", zh: "特效", en: "Effects", Icon: studioIcons.effect },
    { id: "style", zh: "样式", en: "Styles", Icon: studioIcons.style },
    { id: "animation", zh: "动画", en: "Animation", Icon: studioIcons.animation },
    { id: "transition", zh: "转场", en: "Transitions", Icon: studioIcons.transition },
  ],
] as const;

export type BinTab = typeof tabClusters[number][number]["id"];

export function StudioBinTabs({ selected, onSelect }: {
  readonly selected: BinTab;
  readonly onSelect: (tab: BinTab) => void;
}) {
  const toolbar = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState({ left: false, right: false });
  const english = document.documentElement.lang.startsWith("en");

  useLayoutEffect(() => {
    const bar = toolbar.current;
    const element = viewport.current;
    const content = strip.current;
    if (!bar || !element || !content) return;
    const measure = () => {
      const maximum = element.scrollWidth - element.clientWidth;
      const leftDistance = Math.max(0, Math.min(maximum, element.scrollLeft));
      const rightDistance = maximum - leftDistance;
      const left = leftDistance >= 1;
      const right = rightDistance >= 1;
      bar.style.setProperty("--nle-bin-tab-left-reveal", String(left ? Math.min(1, leftDistance / arrowRevealDistance) : 0));
      bar.style.setProperty("--nle-bin-tab-right-reveal", String(right ? Math.min(1, rightDistance / arrowRevealDistance) : 0));
      setHidden(previous => previous.left === left && previous.right === right ? previous : { left, right });
    };
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      const maximum = element.scrollWidth - element.clientWidth;
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientWidth : 1;
      const next = Math.max(0, Math.min(maximum, element.scrollLeft + event.deltaY * scale));
      if (Math.abs(next - element.scrollLeft) < 1) return;
      event.preventDefault();
      element.scrollLeft = next;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(content);
    element.addEventListener("scroll", measure, { passive: true });
    element.addEventListener("wheel", wheel, { passive: false });
    measure();
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", measure);
      element.removeEventListener("wheel", wheel);
    };
  }, []);

  const scroll = (direction: -1 | 1) => {
    const element = viewport.current;
    if (!element) return;
    element.scrollBy({ left: direction * Math.max(48, element.clientWidth - 64),
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  };

  return <div className="nle-bin-tabbar" ref={toolbar}>
    <div className="nle-bin-tabs" ref={viewport} role="tablist" aria-label={english ? "Library categories" : "素材和编辑栏目"}>
      <div className="nle-bin-tab-strip" ref={strip}>
        {tabClusters.map((cluster, clusterIndex) => <Fragment key={clusterIndex}>
          {clusterIndex > 0 && <span className="nle-bin-tab-divider" aria-hidden="true"/>}
          {cluster.map(({ id, zh, en, Icon }) => <button type="button" role="tab" aria-selected={selected === id}
            key={id} onFocus={event => {
              const tab = event.currentTarget;
              if (tab.matches(":focus-visible")) tab.scrollIntoView({ block: "nearest", inline: "nearest" });
            }}
            onClick={() => onSelect(id)}>
            <Icon size={18} strokeWidth={1.6}/><span>{english ? en : zh}</span>
          </button>)}
        </Fragment>)}
      </div>
    </div>
    {hidden.left && <IconButton className="nle-bin-tab-arrow left" tabIndex={-1} label={english ? "Scroll categories left" : "向左查看更多栏目"}
      onClick={() => scroll(-1)}><ChevronsLeft size={20} strokeWidth={2.2}/></IconButton>}
    {hidden.right && <IconButton className="nle-bin-tab-arrow right" tabIndex={-1} label={english ? "Scroll categories right" : "向右查看更多栏目"}
      onClick={() => scroll(1)}><ChevronsRight size={20} strokeWidth={2.2}/></IconButton>}
  </div>;
}
