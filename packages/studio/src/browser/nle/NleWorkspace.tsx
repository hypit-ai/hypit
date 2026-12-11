import { useEffect } from "react";
import { MotionConfig } from "motion/react";
import { Studio } from "./Studio.js";
import { configureStudioApi } from "./api.js";
import { syncActiveLocale, useLocale } from "../shared/i18n.js";
import { ensureNleLocaleLoaded } from "./i18n.js";
import "./base.css";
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
  /** Callback when the attached Product Session expires or closes on the Host so the shell can re-attach. */
  readonly onSessionExpired?: () => void;
  /** Active resolved BCP-47 locale synchronized from the Studio I18nProvider. */
  readonly locale?: string;
  /** Whether this keep-alive workspace pane is currently active/visible. */
  readonly active?: boolean;
};

export function NleWorkspace({
  apiBase,
  surfaceId,
  mode,
  onModeChange,
  onSessionExpired,
  locale: localeProp,
  active = true,
}: NleWorkspaceProps) {
  const contextLocale = useLocale();
  const locale = localeProp ?? contextLocale;
  // Configure before child effects connect to SSE or fetch open projections.
  configureStudioApi({
    apiBase,
    ...(surfaceId === undefined ? {} : { surfaceId }),
  });

  useEffect(() => {
    if (locale !== undefined) {
      syncActiveLocale(locale);
      void ensureNleLocaleLoaded();
    }
  }, [locale]);

  return (
    <div className="nle-workspace-host" data-locale={locale}>
      <MotionConfig reducedMotion="user">
        <Studio
          key={`${apiBase}:${surfaceId ?? ""}`}
          mode={mode}
          active={active}
          {...(onModeChange === undefined ? {} : { onModeChange })}
          {...(onSessionExpired === undefined ? {} : { onSessionExpired })}
        />
      </MotionConfig>
    </div>
  );
}

export default NleWorkspace;
