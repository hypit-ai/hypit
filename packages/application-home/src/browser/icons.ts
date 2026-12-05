const svgNs = "http://www.w3.org/2000/svg";

const paths: Readonly<Record<string, string>> = {
  plus: `<path d="M12 5v14M5 12h14"/>`,
  film: `<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 5v14M17 5v14M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4"/>`,
  canvas: `<rect x="3" y="4" width="7" height="7" rx="1.5"/><rect x="14" y="13" width="7" height="7" rx="1.5"/><path d="M10 7.5h2.5a2 2 0 0 1 2 2V13"/>`,
  image: `<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="m21 15-4.5-4.5L9 18"/>`,
  search: `<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>`,
  sun: `<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>`,
  moon: `<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z"/>`,
  settings: `<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1Z"/>`,
  chevronRight: `<path d="m9 18 6-6-6-6"/>`,
  pin: `<path d="m15 4 5 5-2 2-3-1-4 4 1 3-1.5 1.5-4-4-3.5 3.5 3.5-3.5-4-4L4 9l3 1 4-4-1-3 2-2Z"/>`,
  trash: `<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/>`,
  copy: `<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`,
  external: `<path d="M14 4h6v6M10 14 20 4M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5"/>`,
  refresh: `<path d="M20 11a8 8 0 1 0 2 5.3M20 4v7h-7"/>`,
  folder: `<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>`,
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

/** Miniature architectural preview graphic for Project / Timeline / Canvas cards. */
export function cardArtwork(kind: "project" | "nle" | "canvas"): SVGSVGElement {
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("viewBox", "0 0 240 124");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("card-artwork");

  if (kind === "nle") {
    svg.innerHTML = `
      <rect x="20" y="18" width="200" height="52" rx="6" fill="var(--art-stage)" stroke="var(--border-faint)"/>
      <rect x="20" y="80" width="92" height="10" rx="3" fill="var(--art-clip-a)"/>
      <rect x="118" y="80" width="76" height="10" rx="3" fill="var(--art-clip-b)"/>
      <rect x="44" y="96" width="132" height="8" rx="3" fill="var(--art-clip-c)"/>
      <line x1="96" y1="14" x2="96" y2="110" stroke="var(--accent)" stroke-width="1.5"/>
      <circle cx="96" cy="14" r="2.5" fill="var(--accent)"/>
    `;
  } else if (kind === "canvas") {
    svg.innerHTML = `
      <rect x="26" y="28" width="66" height="44" rx="7" fill="var(--art-stage)" stroke="var(--border-strong)"/>
      <rect x="34" y="38" width="38" height="5" rx="2.5" fill="var(--art-clip-b)"/>
      <rect x="34" y="48" width="24" height="4" rx="2" fill="var(--art-clip-c)"/>
      <rect x="144" y="48" width="70" height="48" rx="7" fill="var(--art-stage)" stroke="var(--border-strong)"/>
      <rect x="152" y="58" width="44" height="5" rx="2.5" fill="var(--art-clip-a)"/>
      <rect x="152" y="68" width="30" height="4" rx="2" fill="var(--art-clip-c)"/>
      <path d="M92 50 C118 50, 118 72, 144 72" stroke="var(--accent)" stroke-width="1.6" stroke-linecap="round"/>
      <circle cx="92" cy="50" r="2.5" fill="var(--accent)"/>
      <circle cx="144" cy="72" r="2.5" fill="var(--accent)"/>
    `;
  } else {
    svg.innerHTML = `
      <rect x="22" y="20" width="124" height="68" rx="7" fill="var(--art-stage)" stroke="var(--border-faint)"/>
      <rect x="154" y="20" width="64" height="32" rx="6" fill="var(--art-stage)" stroke="var(--border-faint)"/>
      <rect x="154" y="58" width="64" height="30" rx="6" fill="var(--art-stage)" stroke="var(--border-faint)"/>
      <rect x="22" y="96" width="110" height="8" rx="3" fill="var(--art-clip-b)"/>
      <rect x="138" y="96" width="80" height="8" rx="3" fill="var(--art-clip-c)"/>
    `;
  }
  return svg;
}

/** Official Hypit lockup: symbol plus wordmark, matching the NLE Studio treatment. */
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

export type CurationArtworkKind = "template" | "component" | "media";

/** Abstract 16:9 artwork for a curation card. Tone selects a composition variant. */
export function curationArtwork(kind: CurationArtworkKind, tone = 0): SVGSVGElement {
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("viewBox", "0 0 320 180");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("curation-artwork");

  if (kind === "template") {
    const accent = tone === 1
      ? `<rect x="250" y="42" width="6" height="72" rx="3" fill="var(--accent)"/>`
      : tone === 2
        ? `<rect x="234" y="40" width="34" height="34" rx="8" stroke="var(--accent)" stroke-width="2"/>`
        : `<circle cx="252" cy="58" r="16" fill="var(--accent)"/><path d="M248 50.5 258 58l-10 7.5Z" fill="var(--art-stage)"/>`;
    svg.innerHTML = `
      <rect x="24" y="22" width="272" height="136" rx="10" fill="var(--art-stage)" stroke="var(--border-faint)"/>
      <rect x="42" y="42" width="86" height="9" rx="4.5" fill="var(--art-clip-a)"/>
      <rect x="42" y="60" width="132" height="6" rx="3" fill="var(--art-clip-b)"/>
      <rect x="42" y="73" width="100" height="6" rx="3" fill="var(--art-clip-c)"/>
      <rect x="42" y="101" width="236" height="20" rx="5" fill="var(--art-clip-b)"/>
      <rect x="50" y="107" width="52" height="8" rx="3" fill="var(--art-clip-c)"/>
      <rect x="110" y="107" width="38" height="8" rx="3" fill="var(--art-clip-a)"/>
      ${accent}
    `;
  } else if (kind === "component") {
    const connector = tone === 1
      ? `M104 61 L216 119`
      : tone === 2
        ? `M104 61 H160 V119 H216`
        : `M104 61 C158 61 158 119 216 119`;
    svg.innerHTML = `
      <rect x="30" y="40" width="74" height="42" rx="8" fill="var(--art-stage)" stroke="var(--border-faint)"/>
      <rect x="216" y="98" width="74" height="42" rx="8" fill="var(--art-stage)" stroke="var(--border-faint)"/>
      <rect x="44" y="52" width="34" height="5" rx="2.5" fill="var(--art-clip-b)"/>
      <rect x="44" y="63" width="50" height="5" rx="2.5" fill="var(--art-clip-c)"/>
      <rect x="230" y="110" width="34" height="5" rx="2.5" fill="var(--art-clip-b)"/>
      <rect x="230" y="121" width="42" height="5" rx="2.5" fill="var(--art-clip-c)"/>
      <path d="${connector}" stroke="var(--accent)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="104" cy="61" r="4" fill="var(--accent)"/>
      <circle cx="216" cy="119" r="4" fill="var(--accent)"/>
    `;
  } else {
    const sunX = tone === 1 ? 86 : tone === 2 ? 160 : 238;
    const sunY = tone === 1 ? 58 : 64;
    const sunR = tone === 1 ? 26 : 18;
    const peak = tone === 2 ? 234 : 206;
    svg.innerHTML = `
      <rect x="24" y="24" width="272" height="132" rx="10" fill="var(--art-stage)" stroke="var(--border-faint)"/>
      <circle cx="${sunX}" cy="${sunY}" r="${sunR}" fill="var(--accent)" opacity=".82"/>
      <path d="M24 132 92 84 146 120 ${peak} 72 296 132Z" fill="var(--art-clip-b)"/>
      <path d="M24 144 118 104 172 132 236 96 296 134V156H24Z" fill="var(--art-clip-c)"/>
      <path d="M24 132 92 84 146 120 ${peak} 72 296 132" stroke="var(--border-strong)" stroke-width="1.2"/>
    `;
  }
  return svg;
}
