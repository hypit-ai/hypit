import { useEffect } from "react";
import { MotionConfig } from "motion/react";
import { NotificationScope } from "./ErrorNotice.js";
import { Studio } from "./Studio.js";
import { configureStudioApi } from "./api.js";
import { syncStudioLocale } from "./studio-locale.js";
import "./base.css";
import "./overlays.css";
import "./library.css";
import "./nle.css";
import "./studio.css";

export type NleWorkspaceProps = {
  /** Base URL for the NLE Product Session API (e.g. `/sessions/<handle>/`). */
  readonly apiBase: string;
  /** Tab-scoped surface identifier forwarded to the Engine for per-Surface isolation. */
  readonly surfaceId?: string;
  /** Active workspace mode owned by the Unified Studio App topbar. */
  readonly mode: "timeline" | "comments";
  /** Callback when keyboard shortcuts inside NLE request switching mode (e.g. Escape from comments). */
  readonly onModeChange?: (mode: "timeline" | "comments") => void;
  /** Active application locale synchronized from the Host (`zh-CN` or `en`). */
  readonly locale?: string;
  /** Whether this keep-alive workspace pane is currently active/visible. */
  readonly active?: boolean;
};

export function NleWorkspace({
  apiBase,
  surfaceId,
  mode,
  onModeChange,
  locale,
  active = true,
}: NleWorkspaceProps) {
  // Configure before child effects connect to SSE or fetch open projections.
  configureStudioApi({
    apiBase,
    ...(surfaceId === undefined ? {} : { surfaceId }),
  });

  useEffect(() => {
    if (locale !== undefined) syncStudioLocale(locale);
  }, [locale]);

  return (
    <div className="nle-workspace-host" data-locale={locale}>
      <MotionConfig reducedMotion="user">
        <NotificationScope>
          <Studio
            key={`${apiBase}:${surfaceId ?? ""}`}
            mode={mode}
            active={active}
            {...(onModeChange === undefined ? {} : { onModeChange })}
          />
        </NotificationScope>
      </MotionConfig>
    </div>
  );
}

export default NleWorkspace;
