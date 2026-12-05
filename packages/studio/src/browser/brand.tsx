import type { CurationPosterId } from "./curation.js";

export function HypitBrandMark({ compact = false }: { readonly compact?: boolean }) {
  return (
    <span className="hypit-brand" aria-hidden="true">
      <svg className="hypit-brand-symbol" viewBox="50 180 262 234" preserveAspectRatio="xMidYMid meet">
        <path
          fill="currentColor"
          d="M303.78 277.82c-5.98-8.63-15.83-13.77-26.32-13.77h-93.41c-12.28 0-24.92 7.44-29.6 18.8l-28.26 75.82c-4.6 11.25-4.54 24.05 2.22 34.16 6.79 10.15 19.36 16.15 31.57 16.15h85.98c14.12 0 26.9-8.88 31.84-22.1l29.69-79.57c3.67-9.84 2.29-20.86-3.69-29.48Zm-51.76 99.43c-.94 2.52-3.39 4.22-6.08 4.22h-83.45c-4.34 0-6.68-2.8-7.49-3.99s-2.5-4.43-.84-8.44l23.85-66.24c2.29-6.35 8.08-10.87 14.82-11.22.33-.02.67-.02 1.02-.02h75.41s12.51 1.42 9.29 14.61l-26.53 71.09ZM106.85 361.73s-22.36-11.59-17.66-32.66l29.67-82.23c4.78-13.25 17.36-22.09 31.45-22.09h95.02c6.25 0 12.1 3.03 15.71 8.14l13.89 19.68H161.96c-8.7 0-16.49 5.41-19.52 13.57l-35.59 95.6Zm-33.55-38.46s-22.37-11.59-17.66-32.66l29.67-82.23c4.79-13.25 17.37-22.09 31.45-22.09h89.91c6.25 0 12.1 3.03 15.71 8.14l13.89 19.68H128.43c-8.7 0-16.49 5.41-19.52 13.57l-35.59 95.6Z"
        />
      </svg>
      {!compact && (
        <svg className="hypit-brand-wordmark" viewBox="370 228 422 180" preserveAspectRatio="xMinYMid meet">
          <g fill="currentColor">
            <rect x="692.47" y="276.19" width="19.22" height="90.09" rx="4.12" />
            <path d="M462.31 293.32c-4.51-11.11-12.93-15.68-28.26-17.66-15.52-2-31.17 1.58-36.41 2.96V240.2c0-2.22-1.8-4.02-4.02-4.02h-11.19c-2.22 0-4.02 1.8-4.02 4.02v123.26c0 2.22 1.8 4.02 4.02 4.02h11.19c2.22 0 4.02-1.8 4.02-4.02v-66.25c3.68-1.46 16.84-6.13 30.89-4.57 12.12 1.35 15.81 10.13 16.92 14.75.32 1.33.47 2.68.47 4.03v53.36c0 1.49 1.2 2.68 2.68 2.68h13.65c1.49 0 2.68-1.2 2.68-2.68V307.4c0-4.82-.82-9.63-2.63-14.09Z" />
            <path d="M568.55 346.34v-67.42c0-1.57-1.27-2.85-2.85-2.85h-14.66c-1.57 0-2.85 1.27-2.85 2.85v64.51c0 .58-.19 1.16-.58 1.6-1.62 1.88-7.33 6.23-25.19 5.92-2.22.05-6.37-.58-8.51-1.13-14.03-3.61-12.62-17.41-12.62-33.16v-37.73c0-1.57-1.27-2.85-2.85-2.85h-13.68c-1.57 0-2.85 1.27-2.85 2.85v57.63s-2.72 24.49 25.91 30.92c0 0 3.11.67 7.45 1.01 3.13.16 8.78.27 14.27-.42 6.97-.77 13.42-2.51 17.37-5.02 0 0-1.77 20.45-18.82 23.73-9.86 1.13-24.24-.46-31.62-1.65-2.22-.36-4.33 1.06-4.84 3.24l-2.55 10.92c-.49 2.08.99 4.09 3.1 4.28 7.44.63 23.6 1.84 34.54 1.37 14.62-.61 26.8-6.24 34.06-21.17 7.26-14.93 5.93-37.54 5.93-37.54Z" />
            <path d="M674.19 297.63c-8.46-21.2-28.09-21.76-37.64-22.58-7.78-.66-37.08.93-47.69 1.54-2.17.13-3.86 1.92-3.86 4.1v119.88c0 1.74 1.41 3.14 3.14 3.14h14.17c1.74 0 3.14-1.41 3.14-3.14v-34.16c45.01 4.23 52.91-1.5 60.82-8.86 8.8-8.2 15.13-37.91 7.91-59.92Zm-17.73 33.19c-.27 4.64-1.91 18-19.5 19.22-17.59 1.23-31.5-2.32-31.5-2.32v-54.21c4.62-.18 16.65-.61 25.09-.61 10.64 0 15.27 1.5 21.82 8.32s4.37 24.96 4.09 29.59Z" />
            <path d="M784.34 292.92c1.41 0 2.56-1.15 2.56-2.56v-11.6c0-1.41-1.15-2.56-2.56-2.56h-27.3v-19.11c0-1.32-1.07-2.38-2.38-2.38h-14.87c-1.32 0-2.38 1.07-2.38 2.38v19.11h-10.74c-1.41 0-2.56 1.15-2.56 2.56v11.6c0 1.41 1.15 2.56 2.56 2.56h10.74v48.61c0 14.46 11.72 26.19 26.19 26.19h19.46c2.13 0 3.86-1.73 3.86-3.86v-9.69c0-2.13-1.73-3.86-3.86-3.86h-13.53c-6.9 0-12.48-5.59-12.48-12.48v-44.92h27.3Z" />
          </g>
          <circle fill="var(--studio-accent-hover, #e4434d)" cx="703.1" cy="250.37" r="14.18" />
        </svg>
      )}
    </span>
  );
}

export function CurationPoster({ poster }: { readonly poster: CurationPosterId }) {
  switch (poster) {
    case "keynote-open":
      return (
        <svg className="curation-svg" viewBox="0 0 640 360" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <defs>
            <linearGradient id="cp-keynote" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#121216" />
              <stop offset="55%" stopColor="#1c141d" />
              <stop offset="100%" stopColor="#2a1622" />
            </linearGradient>
            <radialGradient id="cp-keynote-glow" cx="72%" cy="28%" r="55%">
              <stop offset="0%" stopColor="#de3b67" stopOpacity="0.48" />
              <stop offset="100%" stopColor="#de3b67" stopOpacity="0" />
            </radialGradient>
          </defs>
          <rect width="640" height="360" fill="url(#cp-keynote)" />
          <rect width="640" height="360" fill="url(#cp-keynote-glow)" />
          <circle cx="468" cy="112" r="96" fill="none" stroke="rgba(255,255,255,0.14)" strokeWidth="1" />
          <circle cx="468" cy="112" r="144" fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="1" />
          <text x="42" y="130" fill="rgba(255,255,255,0.45)" fontSize="12" letterSpacing="3">HYPIT STUDIO · FILM</text>
          <text x="42" y="186" fill="#ffffff" fontSize="42" fontWeight="650" letterSpacing="-1.2">Keynote 01</text>
          <rect x="42" y="214" width="112" height="3" rx="1.5" fill="#de3b67" />
          <rect x="42" y="280" width="556" height="38" rx="6" fill="rgba(255,255,255,0.05)" stroke="rgba(255,255,255,0.09)" />
          <rect x="54" y="292" width="146" height="14" rx="3" fill="rgba(222,59,103,0.72)" />
          <rect x="208" y="292" width="214" height="14" rx="3" fill="rgba(255,255,255,0.2)" />
          <rect x="430" y="292" width="112" height="14" rx="3" fill="rgba(255,255,255,0.12)" />
        </svg>
      );
    case "ranking-bars":
      return (
        <svg className="curation-svg" viewBox="0 0 640 360" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <rect width="640" height="360" fill="#131419" />
          <text x="44" y="64" fill="rgba(255,255,255,0.5)" fontSize="11" letterSpacing="2.4">TIER BOARD · 60FPS</text>
          {[
            { y: 92, label: "S", color: "#de3b67", w: 410 },
            { y: 146, label: "A", color: "#f59e0b", w: 340 },
            { y: 200, label: "B", color: "#38bdf8", w: 268 },
            { y: 254, label: "C", color: "#34d399", w: 196 },
          ].map((row) => (
            <g key={row.label}>
              <rect x="44" y={row.y} width="42" height="38" rx="6" fill={row.color} />
              <text x="65" y={row.y + 25} textAnchor="middle" fill="#111" fontSize="18" fontWeight="700">{row.label}</text>
              <rect x="98" y={row.y} width="498" height="38" rx="6" fill="rgba(255,255,255,0.04)" />
              <rect x="98" y={row.y} width={row.w} height="38" rx="6" fill={row.color} fillOpacity="0.24" />
            </g>
          ))}
        </svg>
      );
    case "canvas-board":
      return (
        <svg className="curation-svg" viewBox="0 0 640 360" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <rect width="640" height="360" fill="#121318" />
          <path d="M226 146 C 282 146, 286 190, 344 190" fill="none" stroke="#de3b67" strokeWidth="2.2" />
          <path d="M226 242 C 282 242, 286 204, 344 204" fill="none" stroke="rgba(255,255,255,0.28)" strokeWidth="1.8" />
          <rect x="52" y="88" width="174" height="114" rx="12" fill="#1d1f28" stroke="rgba(255,255,255,0.12)" />
          <rect x="66" y="102" width="146" height="68" rx="7" fill="#2c2030" />
          <text x="66" y="190" fill="rgba(255,255,255,0.72)" fontSize="12">Concept Image · 1K</text>
          <rect x="52" y="218" width="174" height="72" rx="12" fill="#1b1d25" stroke="rgba(255,255,255,0.1)" />
          <text x="66" y="250" fill="rgba(255,255,255,0.52)" fontSize="11">Voice Design · 2.5</text>
          <rect x="66" y="262" width="128" height="12" rx="6" fill="rgba(255,255,255,0.12)" />
          <rect x="344" y="110" width="242" height="168" rx="14" fill="#1d1e27" stroke="rgba(222,59,103,0.55)" strokeWidth="1.5" />
          <rect x="360" y="126" width="210" height="116" rx="8" fill="#2b1724" />
          <circle cx="465" cy="184" r="22" fill="rgba(255,255,255,0.16)" />
          <polygon points="460,174 476,184 460,194" fill="#fff" />
          <text x="360" y="264" fill="#fff" fontSize="12" fontWeight="600">Image → Video · 0:04</text>
        </svg>
      );
    case "vertical-cut":
      return (
        <svg className="curation-svg" viewBox="0 0 640 360" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <defs>
            <linearGradient id="cp-vert" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#161822" />
              <stop offset="100%" stopColor="#1f2536" />
            </linearGradient>
          </defs>
          <rect width="640" height="360" fill="url(#cp-vert)" />
          <rect x="236" y="34" width="168" height="292" rx="18" fill="#0d0e13" stroke="rgba(255,255,255,0.18)" strokeWidth="1.5" />
          <rect x="252" y="54" width="136" height="186" rx="10" fill="#1d2436" />
          <rect x="260" y="256" width="120" height="20" rx="5" fill="#de3b67" />
          <text x="320" y="270" textAnchor="middle" fill="#fff" fontSize="11" fontWeight="700">ACTIVE CAPTION</text>
          <rect x="272" y="286" width="96" height="8" rx="4" fill="rgba(255,255,255,0.22)" />
        </svg>
      );
    case "chart-motion":
      return (
        <svg className="curation-svg" viewBox="0 0 640 360" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <rect width="640" height="360" fill="#111318" />
          <path d="M52 276 Q 170 250, 250 184 T 456 122 T 588 76" fill="none" stroke="#38bdf8" strokeWidth="3" />
          <path d="M52 276 Q 170 250, 250 184 T 456 122 T 588 76 L 588 308 L 52 308 Z" fill="rgba(56,189,248,0.12)" />
          <circle cx="456" cy="122" r="7" fill="#de3b67" stroke="#fff" strokeWidth="2" />
          <rect x="404" y="64" width="104" height="34" rx="8" fill="#1d212c" stroke="rgba(255,255,255,0.14)" />
          <text x="456" y="85" textAnchor="middle" fill="#fff" fontSize="13" fontWeight="600">+248% FPS</text>
        </svg>
      );
    case "whiteboard-course":
      return (
        <svg className="curation-svg" viewBox="0 0 640 360" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <rect width="640" height="360" fill="#18191e" />
          <rect x="64" y="66" width="210" height="120" rx="12" fill="rgba(255,255,255,0.05)" stroke="rgba(255,255,255,0.14)" />
          <text x="86" y="114" fill="#fff" fontSize="20" fontWeight="650">01 · Concept</text>
          <text x="86" y="144" fill="rgba(255,255,255,0.52)" fontSize="13">Chapter card & callouts</text>
          <path d="M292 126 L 352 186" stroke="#de3b67" strokeWidth="2.4" strokeDasharray="5 5" />
          <rect x="366" y="156" width="210" height="128" rx="12" fill="rgba(222,59,103,0.12)" stroke="rgba(222,59,103,0.45)" />
          <text x="388" y="206" fill="#fff" fontSize="20" fontWeight="650">02 · Diagram</text>
          <text x="388" y="236" fill="rgba(255,255,255,0.62)" fontSize="13">Synced voice + motion</text>
        </svg>
      );
  }
}
