import logoLight from "./assets/logo-line-light.svg";
import logoDark from "./assets/logo-line-dark.svg";
import type { CurationPosterId } from "./curation.js";

export function HypitBrandMark() {
  return (
    <span className="hypit-brand" aria-hidden="true">
      <img className="hypit-brand-light" src={logoLight} alt="" />
      <img className="hypit-brand-dark" src={logoDark} alt="" />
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
          <text x="42" y="130" fill="rgba(255,255,255,0.45)" fontSize="12" letterSpacing="3">HYPIT STUDIO FILM</text>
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
          <text x="44" y="64" fill="rgba(255,255,255,0.5)" fontSize="11" letterSpacing="2.4">TIER BOARD / 60FPS</text>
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
          <text x="66" y="190" fill="rgba(255,255,255,0.72)" fontSize="12">Concept Image / 1K</text>
          <rect x="52" y="218" width="174" height="72" rx="12" fill="#1b1d25" stroke="rgba(255,255,255,0.1)" />
          <text x="66" y="250" fill="rgba(255,255,255,0.52)" fontSize="11">Voice Design / 2.5</text>
          <rect x="66" y="262" width="128" height="12" rx="6" fill="rgba(255,255,255,0.12)" />
          <rect x="344" y="110" width="242" height="168" rx="14" fill="#1d1e27" stroke="rgba(222,59,103,0.55)" strokeWidth="1.5" />
          <rect x="360" y="126" width="210" height="116" rx="8" fill="#2b1724" />
          <circle cx="465" cy="184" r="22" fill="rgba(255,255,255,0.16)" />
          <polygon points="460,174 476,184 460,194" fill="#fff" />
          <text x="360" y="264" fill="#fff" fontSize="12" fontWeight="600">Image → Video / 0:04</text>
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
          <text x="86" y="114" fill="#fff" fontSize="20" fontWeight="650">01 Concept</text>
          <text x="86" y="144" fill="rgba(255,255,255,0.52)" fontSize="13">Chapter card & callouts</text>
          <path d="M292 126 L 352 186" stroke="#de3b67" strokeWidth="2.4" strokeDasharray="5 5" />
          <rect x="366" y="156" width="210" height="128" rx="12" fill="rgba(222,59,103,0.12)" stroke="rgba(222,59,103,0.45)" />
          <text x="388" y="206" fill="#fff" fontSize="20" fontWeight="650">02 Diagram</text>
          <text x="388" y="236" fill="rgba(255,255,255,0.62)" fontSize="13">Synced voice + motion</text>
        </svg>
      );
  }
}
