import type { CurationPosterId } from "./mock-curation.js";

const svgNs = "http://www.w3.org/2000/svg";

const paths: Readonly<Record<string, string>> = {
  plus: `<path d="M12 5v14M5 12h14"/>`,
  film: `<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 5v14M17 5v14M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4"/>`,
  canvas: `<rect x="3" y="4" width="7" height="7" rx="1.5"/><rect x="14" y="13" width="7" height="7" rx="1.5"/><path d="M10 7.5h2.5a2 2 0 0 1 2 2V13"/>`,
  image: `<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="m21 15-4.5-4.5L9 18"/>`,
  audio: `<path d="M9 18V6l11-2v12"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>`,
  package: `<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="M12 12 20 7.5M12 12v9M12 12 4 7.5"/>`,
  search: `<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>`,
  sun: `<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>`,
  moon: `<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z"/>`,
  settings: `<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1Z"/>`,
  chevronRight: `<path d="m9 18 6-6-6-6"/>`,
  pin: `<path d="m15 4 5 5-2 2-3-1-4 4 1 3-1.5 1.5-4-4-3.5 3.5 3.5-3.5-4-4L4 9l3 1 4-4-1-3 2-2Z"/>`,
  trash: `<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/>`,
  copy: `<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`,
  external: `<path d="M14 4h6v6M10 14 20 4M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5"/>`,
  arrowUpRight: `<path d="M7 17 17 7M8 7h9v9"/>`,
  refresh: `<path d="M20 11a8 8 0 1 0 2 5.3M20 4v7h-7"/>`,
  folder: `<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>`,
  sparkles: `<path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z"/>`,
  x: `<path d="M18 6 6 18M6 6l12 12"/>`,
};

export type IconName = keyof typeof paths;

export function icon(name: IconName, size = 15): SVGSVGElement {
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.65");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = paths[name] ?? "";
  return svg;
}

/** Official Hypit brand lockup matching NLE Studio's HypitBrand.tsx. */
export function hypitBrand(): HTMLSpanElement {
  const lockup = document.createElement("span");
  lockup.className = "brand-lockup";
  lockup.setAttribute("role", "img");
  lockup.setAttribute("aria-label", "Hypit");

  const symbol = document.createElementNS(svgNs, "svg");
  symbol.setAttribute("class", "brand-symbol");
  symbol.setAttribute("viewBox", "50 180 262 234");
  symbol.setAttribute("aria-hidden", "true");
  symbol.setAttribute("preserveAspectRatio", "xMidYMid meet");
  symbol.innerHTML = `<path fill="currentColor" d="M303.78,277.82c-5.98-8.63-15.83-13.77-26.32-13.77h-93.41c-12.28,0-24.92,7.44-29.6,18.8l-28.26,75.82c-4.6,11.25-4.54,24.05,2.22,34.16,6.79,10.15,19.36,16.15,31.57,16.15h85.98c14.12,0,26.9-8.88,31.84-22.1l29.69-79.57c3.67-9.84,2.29-20.86-3.69-29.48v-.02h-.02ZM252.02,377.25c-.94,2.52-3.39,4.22-6.08,4.22h-83.45c-4.34,0-6.68-2.8-7.49-3.99s-2.5-4.43-.84-8.44l23.85-66.24c2.29-6.35,8.08-10.87,14.82-11.22.33-.02.67-.02,1.02-.02h75.41s12.51,1.42,9.29,14.61l-26.53,71.09h0ZM106.85,361.73s-22.36-11.59-17.66-32.66l29.67-82.23c4.78-13.25,17.36-22.09,31.45-22.09h95.02c6.25,0,12.1,3.03,15.71,8.14l13.89,19.68h-112.97c-8.7,0-16.49,5.41-19.52,13.57l-35.59,95.6h0ZM73.3,323.27s-22.37-11.59-17.66-32.66l29.67-82.23c4.79-13.25,17.37-22.09,31.45-22.09h89.91c6.25,0,12.1,3.03,15.71,8.14l13.89,19.68h-107.84c-8.7,0-16.49,5.41-19.52,13.57l-35.59,95.6h-.02Z"/>`;

  const wordmark = document.createElementNS(svgNs, "svg");
  wordmark.setAttribute("class", "brand-wordmark");
  wordmark.setAttribute("viewBox", "370 228 422 180");
  wordmark.setAttribute("aria-hidden", "true");
  wordmark.setAttribute("preserveAspectRatio", "xMinYMid meet");
  wordmark.innerHTML = `<g fill="currentColor">
    <rect x="692.47" y="276.19" width="19.22" height="90.09" rx="4.12" ry="4.12"/>
    <path d="M462.31,293.32c-4.51-11.11-12.93-15.68-28.26-17.66-15.52-2-31.17,1.58-36.41,2.96v-38.42c0-2.22-1.8-4.02-4.02-4.02h-11.19c-2.22,0-4.02,1.8-4.02,4.02v123.26c0,2.22,1.8,4.02,4.02,4.02h11.19c2.22,0,4.02-1.8,4.02-4.02v-66.25c3.68-1.46,16.84-6.13,30.89-4.57,12.12,1.35,15.81,10.13,16.92,14.75.32,1.33.47,2.68.47,4.03v53.36c0,1.49,1.2,2.68,2.68,2.68h13.65c1.49,0,2.68-1.2,2.68-2.68v-57.38c0-4.82-.82-9.63-2.63-14.09h.01Z"/>
    <path d="M568.55,346.34v-67.42c0-1.57-1.27-2.85-2.85-2.85h-14.66c-1.57,0-2.85,1.27-2.85,2.85v64.51c0,.58-.19,1.16-.58,1.6-1.62,1.88-7.33,6.23-25.19,5.92-2.22.05-6.37-.58-8.51-1.13-14.03-3.61-12.62-17.41-12.62-33.16v-37.73c0-1.57-1.27-2.85-2.85-2.85h-13.68c-1.57,0-2.85,1.27-2.85,2.85v57.63s-2.72,24.49,25.91,30.92c0,0,3.11.67,7.45,1.01h-.02s.13,0,.38.03c.07,0,.15,0,.23.02.19.02.42.02.69.04.25.02.51.02.77.04,2.94.14,8.59.25,14.08-.44h-.05c6.97-.77,13.42-2.51,17.37-5.02,0,0-1.77,20.45-18.82,23.73-9.86,1.13-24.24-.46-31.62-1.65-2.22-.36-4.33,1.06-4.84,3.24l-2.55,10.92c-.49,2.08.99,4.09,3.1,4.28,7.44.63,23.6,1.84,34.54,1.37,14.62-.61,26.8-6.24,34.06-21.17,7.26-14.93,5.93-37.54,5.93-37.54h.03Z"/>
    <path d="M674.19,297.63c-8.46-21.2-28.09-21.76-37.64-22.58-7.78-.66-37.08.93-47.69,1.54-2.17.13-3.86,1.92-3.86,4.1v119.88c0,1.74,1.41,3.14,3.14,3.14h14.17c1.74,0,3.14-1.41,3.14-3.14v-34.16c45.01,4.23,52.91-1.5,60.82-8.86,8.8-8.2,15.13-37.91,7.91-59.92h.01ZM656.46,330.82c-.27,4.64-1.91,18-19.5,19.22-17.59,1.23-31.5-2.32-31.5-2.32v-54.21c4.62-.18,16.65-.61,25.09-.61,10.64,0,15.27,1.5,21.82,8.32s4.37,24.96,4.09,29.59h0Z"/>
    <path d="M784.34,292.92c1.41,0,2.56-1.15,2.56-2.56v-11.6c0-1.41-1.15-2.56-2.56-2.56h-27.3v-19.11c0-1.32-1.07-2.38-2.38-2.38h-14.87c-1.32,0-2.38,1.07-2.38,2.38v19.11h-10.74c-1.41,0-2.56,1.15-2.56,2.56v11.6c0,1.41,1.15,2.56,2.56,2.56h10.74v48.61c0,14.46,11.72,26.19,26.19,26.19h19.46c2.13,0,3.86-1.73,3.86-3.86v-9.69c0-2.13-1.73-3.86-3.86-3.86h-13.53c-6.9,0-12.48-5.59-12.48-12.48v-44.92h27.3-.01Z"/>
  </g>
  <circle fill="#e83f5f" cx="703.1" cy="250.37" r="14.18"/>`;

  lockup.append(symbol, wordmark);
  return lockup;
}

/**
 * Art-directed 16:9 editorial poster specimens for the Discover gallery.
 * Each specimen previews the real visual language of the template, component or media asset
 * rather than generic wireframe boxes.
 */
export function curationPoster(id: CurationPosterId): HTMLElement {
  const stage = document.createElement("div");
  stage.className = `poster poster-${id}`;
  stage.setAttribute("aria-hidden", "true");

  if (id === "keynote-open") {
    stage.innerHTML = `
      <div class="p-glow p-glow-rose"></div>
      <div class="p-keynote">
        <span class="p-eyebrow">KEYNOTE · 01</span>
        <strong class="p-headline">Introducing<br/>Hypit Studio</strong>
        <span class="p-timecode">00:00:04:12</span>
      </div>
    `;
  } else if (id === "ranking-bars") {
    stage.innerHTML = `
      <div class="p-bars">
        <div class="p-bar-row active"><span class="p-rank">01</span><div class="p-bar-track"><div class="p-bar-fill" style="width:92%"></div></div><span class="p-val">98.4</span></div>
        <div class="p-bar-row"><span class="p-rank">02</span><div class="p-bar-track"><div class="p-bar-fill" style="width:76%"></div></div><span class="p-val">84.1</span></div>
        <div class="p-bar-row"><span class="p-rank">03</span><div class="p-bar-track"><div class="p-bar-fill" style="width:61%"></div></div><span class="p-val">71.9</span></div>
        <div class="p-bar-row"><span class="p-rank">04</span><div class="p-bar-track"><div class="p-bar-fill" style="width:45%"></div></div><span class="p-val">56.2</span></div>
      </div>
    `;
  } else if (id === "city-aerial") {
    stage.innerHTML = `
      <div class="p-skyline">
        <div class="p-sun-orb"></div>
        <svg viewBox="0 0 320 180" preserveAspectRatio="xMidYMax slice">
          <path fill="rgba(10,12,20,0.58)" d="M0 180V122h18V96h16v26h14V78h22v44h10V64h26v58h14V88h18v34h12V54h20v68h14V92h24v30h16V70h22v52h18V104h26v18h30v58H0Z"/>
          <path fill="rgba(7,9,15,0.9)" d="M0 180V136h26v-18h20v18h18V102h24v34h16v-24h22v24h18V90h28v46h20v-20h26v20h22v-30h24v30h24v-14h32v58H0Z"/>
        </svg>
        <div class="p-film-guides"></div>
      </div>
    `;
  } else if (id === "vertical-cut") {
    stage.innerHTML = `
      <div class="p-vertical-stage">
        <div class="p-phone-frame">
          <div class="p-phone-glow"></div>
          <div class="p-phone-caption"><span>节奏</span><mark>自动卡点</mark></div>
          <div class="p-wave-bars">
            <i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i>
          </div>
        </div>
      </div>
    `;
  } else if (id === "auto-captions") {
    stage.innerHTML = `
      <div class="p-caption-stage">
        <div class="p-caption-line">
          <span>让每一帧</span>
          <mark>精确对齐</mark>
          <span>语音节奏</span>
        </div>
        <div class="p-caption-track">
          <span class="p-seg"></span>
          <span class="p-seg active"></span>
          <span class="p-seg"></span>
          <span class="p-playhead"></span>
        </div>
      </div>
    `;
  } else if (id === "brush-title") {
    stage.innerHTML = `
      <div class="p-brush-stage">
        <svg class="p-brush-stroke" viewBox="0 0 280 90" fill="none">
          <path d="M24 62 C78 24, 152 18, 256 44" stroke="#de3b67" stroke-width="10" stroke-linecap="round" opacity="0.26"/>
          <path d="M36 66 C94 34, 166 28, 248 48" stroke="#de3b67" stroke-width="2.2" stroke-linecap="round"/>
        </svg>
        <span class="p-brush-text">Chapter 02</span>
      </div>
    `;
  } else if (id === "whiteboard-course") {
    stage.innerHTML = `
      <div class="p-board-stage">
        <div class="p-board-card a"><span>01</span><strong>概念拆解</strong></div>
        <svg class="p-board-arrow" viewBox="0 0 64 24" fill="none">
          <path d="M4 14 C22 4, 40 4, 56 12" stroke="#de3b67" stroke-width="2" stroke-linecap="round"/>
          <path d="M51 7 L58 12.5 L50 16" stroke="#de3b67" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <div class="p-board-card b"><span>02</span><strong>案例推演</strong></div>
      </div>
    `;
  } else if (id === "chart-motion") {
    stage.innerHTML = `
      <div class="p-chart-stage">
        <svg viewBox="0 0 320 180" fill="none">
          <defs>
            <linearGradient id="hypitChartArea" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#de3b67" stop-opacity="0.34"/>
              <stop offset="100%" stop-color="#de3b67" stop-opacity="0"/>
            </linearGradient>
          </defs>
          <path d="M24 144 C76 138, 102 106, 150 96 C198 86, 224 58, 286 40 L286 154 L24 154 Z" fill="url(#hypitChartArea)"/>
          <path d="M24 144 C76 138, 102 106, 150 96 C198 86, 224 58, 286 40" stroke="#de3b67" stroke-width="2.4" stroke-linecap="round"/>
          <circle cx="222" cy="64" r="5" fill="#ffffff" stroke="#de3b67" stroke-width="2.5"/>
          <line x1="222" y1="70" x2="222" y2="154" stroke="rgba(255,255,255,0.18)" stroke-dasharray="3 3"/>
        </svg>
        <span class="p-chart-callout">+42.8%</span>
      </div>
    `;
  } else {
    stage.innerHTML = `
      <div class="p-macro-stage">
        <div class="p-bokeh a"></div>
        <div class="p-bokeh b"></div>
        <div class="p-bokeh c"></div>
        <div class="p-reticle"><span>f/1.4 · MACRO</span></div>
      </div>
    `;
  }
  return stage;
}
