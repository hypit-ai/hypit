import { useEffect, useMemo } from "react";
import { MotionConfig } from "motion/react";
import type { SurfaceFocusTarget } from "@hypit/application/bridge";
import type { ApplicationPreviewQuality, ApplicationPreviewTransport } from "../api.js";
import { Studio } from "./Studio.js";
import { createNleSessionClient, NleClientContext } from "./api.js";
import { syncActiveLocale, useLocale } from "../shared/i18n.js";
import { ensureNleLocaleLoaded } from "./i18n.js";
import "./base.css";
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
  readonly connection?: number;
  readonly onSessionExpired?: () => void;
  /** Active resolved BCP-47 locale synchronized from the Studio I18nProvider. */
  readonly locale?: string;
  /** Project identifier owned by the active Unified Studio workspace. */
  readonly projectId: string;
  /** Whether the connected ApplicationHost exposes local filesystem capabilities. */
  readonly localFilesystem?: boolean;
  /** Host-owned background segment prerender setting synchronized via ApplicationHost settings. */
  readonly prerenderEnabled?: boolean;
  readonly onSetPrerender?: (enabled: boolean) => void;
  readonly previewQuality?: ApplicationPreviewQuality;
  readonly onSetPreviewQuality?: (quality: ApplicationPreviewQuality) => void;
  readonly previewTransport?: ApplicationPreviewTransport;
  readonly onSetPreviewTransport?: (transport: ApplicationPreviewTransport) => void;
  /** Whether this keep-alive workspace pane is currently active/visible. */
  readonly active?: boolean;
  /** Whether the browser tab / embedded surface currently holds window focus. */
  readonly windowFocused?: boolean;
  /** Optional navigation focus target from `shell.navigate`. */
  readonly pendingFocus?: { readonly token: number; readonly focus: SurfaceFocusTarget };
};

export function NleWorkspace({
  apiBase,
  surfaceId,
  mode,
  onModeChange,
  onSessionExpired,
  connection = 0,
  locale: localeProp,
  projectId,
  localFilesystem = false,
  prerenderEnabled = true,
  onSetPrerender,
  previewQuality = "auto",
  onSetPreviewQuality,
  previewTransport = "realtime",
  onSetPreviewTransport,
  active = true,
  windowFocused = true,
  pendingFocus,
}: NleWorkspaceProps) {
  const contextLocale = useLocale();
  const locale = localeProp ?? contextLocale;
  const client = useMemo(
    () => createNleSessionClient({
      projectId,
      apiBase,
      ...(surfaceId === undefined ? {} : { surfaceId }),
    }),
    [projectId, apiBase, surfaceId],
  );

  useEffect(() => {
    if (locale !== undefined) {
      syncActiveLocale(locale);
      void ensureNleLocaleLoaded();
    }
  }, [locale]);

  return (
    <NleClientContext.Provider value={client}>
      <div className="nle-workspace-host" data-locale={locale}>
        <MotionConfig reducedMotion="user">
          <Studio
            key={`${projectId}:${apiBase}:${surfaceId ?? ""}`}
            mode={mode}
            active={active}
            windowFocused={windowFocused}
            {...(pendingFocus === undefined ? {} : { pendingFocus })}
            connection={connection}
            localFilesystem={localFilesystem}
            prerenderEnabled={prerenderEnabled}
            {...(onSetPrerender === undefined ? {} : { onSetPrerender })}
            previewQuality={previewQuality}
            {...(onSetPreviewQuality === undefined ? {} : { onSetPreviewQuality })}
            previewTransport={previewTransport}
            {...(onSetPreviewTransport === undefined ? {} : { onSetPreviewTransport })}
            projectId={projectId}
            {...(onModeChange === undefined ? {} : { onModeChange })}
            {...(onSessionExpired === undefined ? {} : { onSessionExpired })}
          />
        </MotionConfig>
      </div>
    </NleClientContext.Provider>
  );
}

export default NleWorkspace;
