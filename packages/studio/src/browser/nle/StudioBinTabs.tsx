import { ChevronsLeft, ChevronsRight } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { IconButton } from "./common.js";
import { useNleT } from "./i18n.js";
import { studioIcons } from "./studio-icons.js";

const arrowRevealDistance = 24;

const tabs = [
  { id: "assets", labelKey: "bin.tab.assets", Icon: studioIcons.assets },
  { id: "audio", labelKey: "bin.tab.audio", Icon: studioIcons.audio },
  { id: "text", labelKey: "bin.tab.text", Icon: studioIcons.text },
  { id: "subtitle", labelKey: "bin.tab.subtitle", Icon: studioIcons.subtitle },
  { id: "sticker", labelKey: "bin.tab.sticker", Icon: studioIcons.sticker },
  { id: "shape", labelKey: "bin.tab.shape", Icon: studioIcons.shape },
  { id: "component", labelKey: "bin.tab.component", Icon: studioIcons.component },
  { id: "filter", labelKey: "bin.tab.filter", Icon: studioIcons.filter },
  { id: "effect", labelKey: "bin.tab.effect", Icon: studioIcons.effect },
  { id: "style", labelKey: "bin.tab.style", Icon: studioIcons.style },
  { id: "animation", labelKey: "bin.tab.animation", Icon: studioIcons.animation },
  { id: "transition", labelKey: "bin.tab.transition", Icon: studioIcons.transition },
] as const;

export type BinTab = typeof tabs[number]["id"];

export function StudioBinTabs({ selected, onSelect }: {
  readonly selected: BinTab;
  readonly onSelect: (tab: BinTab) => void;
}) {
  const t = useNleT();
  const toolbar = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState({ left: false, right: false });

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
    <div className="nle-bin-tabs" ref={viewport} role="tablist" aria-label={t("bin.tabsAria")}>
      <div className="nle-bin-tab-strip" ref={strip}>
        {tabs.map(({ id, labelKey, Icon }) => <button type="button" role="tab" aria-selected={selected === id}
          key={id} onFocus={event => {
            const tab = event.currentTarget;
            if (tab.matches(":focus-visible")) tab.scrollIntoView({ block: "nearest", inline: "nearest" });
          }}
          onClick={event => {
            onSelect(id);
            const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest", behavior: reduced ? "instant" : "smooth" });
          }}>
          <Icon size={18} strokeWidth={1.6}/><span>{t(labelKey)}</span>
        </button>)}
      </div>
    </div>
    {hidden.left && <IconButton className="nle-bin-tab-arrow left" tabIndex={-1} label={t("bin.scrollLeft")}
      onClick={() => scroll(-1)}><ChevronsLeft size={20} strokeWidth={2.2}/></IconButton>}
    {hidden.right && <IconButton className="nle-bin-tab-arrow right" tabIndex={-1} label={t("bin.scrollRight")}
      onClick={() => scroll(1)}><ChevronsRight size={20} strokeWidth={2.2}/></IconButton>}
  </div>;
}
