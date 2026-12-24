/** Official 3-layer slanted Hypit emblem path (`viewBox="0 0 320 276"`). */
export const HYPIT_SYMBOL_PATH =
  "M307.75,113.21c-7.4-10.67-19.58-17.03-32.56-17.03h-115.55c-15.19,0-30.82,9.2-36.62,23.25l-34.96,93.79c-5.69,13.92-5.62,29.75,2.75,42.26,8.4,12.55,23.95,19.98,39.05,19.98h106.35c17.46,0,33.28-10.99,39.39-27.34l36.73-98.43c4.54-12.17,2.83-25.8-4.57-36.46Zm-64.03,123c-1.16,3.12-4.19,5.22-7.52,5.22h-103.23c-5.37,0-8.26-3.46-9.26-4.94s-3.09-5.48-1.04-10.44l29.5-81.94c2.83-7.85,10-13.45,18.33-13.88,.41-.02,.83-.03,1.26-.03h93.28s15.48,1.76,11.49,18.07l-32.82,87.94Zm-179.57-19.2s-27.66-14.34-21.84-40.4l36.7-101.72c5.91-16.39,21.47-27.32,38.9-27.32h117.54c7.73,0,14.97,3.75,19.43,10.07l17.18,24.34H132.32c-10.76,0-20.4,6.69-24.15,16.78l-44.02,118.25Zm-41.5-47.57S-5.02,155.1,.8,129.04L37.5,27.32C43.42,10.93,58.98,0,76.4,0h111.21c7.73,0,14.97,3.75,19.43,10.07l17.18,24.34H90.82c-10.76,0-20.4,6.69-24.15,16.78L22.65,169.44Z";

/**
 * Hypit brand lockup — the official hypit.svg artwork (pink gradient symbol,
 * Cherry-Rose dot); the wordmark follows the surrounding text color so it
 * stays legible on both light and dark topbars.
 */
export function HypitBrandMark() {
  return (
    <span className="hypit-brand" aria-hidden="true">
      <svg
        className="hypit-brand-svg"
        viewBox="0 0 905.35 275.45"
        role="img"
        aria-hidden="true"
        shapeRendering="geometricPrecision"
      >
        <defs>
        <linearGradient id="hypit-brand-mark-gradient" x1="59.44" y1="10.91" x2="254.94" y2="257.67" gradientUnits="userSpaceOnUse">
        <stop offset="0" stopColor="#e83f5f"/>
        <stop offset=".14" stopColor="#e94564"/>
        <stop offset=".33" stopColor="#ec5673"/>
        <stop offset=".56" stopColor="#f1738c"/>
        <stop offset=".8" stopColor="#f99aaf"/>
        <stop offset=".88" stopColor="#fcaabd"/>
        </linearGradient>
        </defs>
        <path d={HYPIT_SYMBOL_PATH} fill="url(#hypit-brand-mark-gradient)"/>
        <rect x="788.54" y="111.2" width="23.78" height="111.44" rx="4.12" ry="4.12" fill="currentColor"/>
        <path d="M503.84,132.39c-5.58-13.74-16-19.39-34.96-21.84-19.2-2.48-38.56,1.95-45.04,3.66v-47.53c0-2.75-2.23-4.97-4.97-4.97h-13.84c-2.75,0-4.97,2.23-4.97,4.97V219.15c0,2.75,2.23,4.97,4.97,4.97h13.84c2.75,0,4.97-2.23,4.97-4.97v-81.95c4.55-1.8,20.83-7.58,38.21-5.65,14.99,1.67,19.56,12.53,20.93,18.25,.39,1.64,.58,3.31,.58,4.99v66c0,1.84,1.49,3.32,3.32,3.32h16.89c1.84,0,3.32-1.49,3.32-3.32v-70.98c0-5.96-1.01-11.91-3.25-17.43Z" fill="currentColor"/>
        <path d="M635.25,197.97V114.57c0-1.94-1.57-3.52-3.52-3.52h-18.14c-1.94,0-3.52,1.57-3.52,3.52v79.8c0,.72-.24,1.43-.72,1.98-2.01,2.32-9.07,7.71-31.16,7.32-2.74,.06-7.88-.72-10.53-1.4-17.35-4.46-15.61-21.54-15.61-41.02v-46.67c0-1.94-1.57-3.52-3.52-3.52h-16.92c-1.94,0-3.52,1.57-3.52,3.52v71.29s-3.37,30.29,32.05,38.25c0,0,3.85,.83,9.22,1.25h-.03s.16,.01,.47,.04c.09,0,.19,.01,.29,.02,.23,.02,.52,.03,.85,.05,.31,.02,.63,.03,.95,.05,3.64,.17,10.63,.31,17.42-.55h-.06c8.62-.95,16.6-3.11,21.49-6.21,0,0-2.19,25.3-23.28,29.35-12.2,1.4-29.99-.57-39.11-2.04-2.74-.44-5.36,1.31-5.99,4.01l-3.16,13.51c-.6,2.57,1.22,5.06,3.84,5.29,9.2,.78,29.19,2.27,42.72,1.7,18.09-.76,33.15-7.72,42.13-26.19,8.98-18.47,7.34-46.43,7.34-46.43Z" fill="currentColor"/>
        <path d="M765.93,137.72c-10.46-26.22-34.75-26.92-46.56-27.93-9.62-.82-45.87,1.15-58.99,1.91-2.68,.16-4.77,2.38-4.77,5.07v9.22s0,5.9,0,5.9v133.17c0,2.15,1.74,3.89,3.89,3.89h17.53c2.15,0,3.89-1.74,3.89-3.89v-42.25c55.67,5.23,65.45-1.86,75.23-10.96,10.89-10.14,18.72-46.89,9.78-74.12Zm-21.93,41.06c-.34,5.74-2.36,22.27-24.12,23.78-21.76,1.52-38.97-2.87-38.97-2.87v-67.06c5.71-.22,20.6-.75,31.04-.75,13.16,0,18.89,1.86,26.99,10.29,8.1,8.43,5.4,30.87,5.06,36.6Z" fill="currentColor"/>
        <circle cx="801.69" cy="79.26" r="17.54" fill="#e83f5f"/>
        <path d="M902.18,131.89c1.75,0,3.17-1.42,3.17-3.17v-14.35c0-1.75-1.42-3.17-3.17-3.17h-33.77v-23.64c0-1.63-1.32-2.95-2.95-2.95h-18.39c-1.63,0-2.95,1.32-2.95,2.95v23.64h-13.28c-1.75,0-3.17,1.42-3.17,3.17v14.35c0,1.75,1.42,3.17,3.17,3.17h13.28v60.13c0,17.89,14.5,32.39,32.39,32.39h24.07c2.63,0,4.77-2.14,4.77-4.77v-11.98c0-2.63-2.14-4.77-4.77-4.77h-16.73c-8.53,0-15.44-6.91-15.44-15.44v-55.56h33.77Z" fill="currentColor"/>
      </svg>
    </span>
  );
}

/**
 * Signed-out guest avatar — shares the New Project card's 20° Cherry-Rose tri-band
 * grammar, rebalanced for a 1:1 circle so the pale blush Band 1 frames the upper-left
 * sky while the crisp white portrait silhouette rests over saturated Band 2 & Band 3.
 */
export function HypitGuestAvatar() {
  return (
    <svg
      className="studio-guest-avatar"
      viewBox="0 0 64 64"
      aria-hidden="true"
      shapeRendering="geometricPrecision"
    >
      <rect width="64" height="64" className="studio-guest-band-1" />
      <polygon points="24,0 88,0 88,64 0.7,64" className="studio-guest-band-2" />
      <polygon points="45,0 88,0 88,64 21.7,64" className="studio-guest-band-3" />
      <g className="studio-guest-silhouette">
        <circle cx="32" cy="23.5" r="10.4" />
        <path d="M8 64 C8 47.8 18.6 37.6 32 37.6 C45.4 37.6 56 47.8 56 64 Z" />
      </g>
    </svg>
  );
}
