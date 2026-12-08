import { useEffect, useMemo, useRef } from "react";
import { MotionConfig } from "motion/react";
import { LoaderCircle } from "lucide-react";
import type { ApplicationAccountProjection, ApplicationByokOverride } from "../api.js";
import { CanvasAppContext } from "./appContext.js";
import { CanvasBoard } from "./board.js";
import { syncActiveLocale, useLocale } from "../shared/i18n.js";
import { ensureCanvasLocaleLoaded, useCanvasT } from "./i18n.js";
import { configureCanvasSession, notify, refreshCatalog, startSession, useCanvasSession } from "./session.js";
import { Notice } from "../shared/Notice.js";
import "./style.css";

export type CanvasWorkspaceProps = {
  /** Base URL for the attached Canvas Product Session (e.g. `/sessions/<handle>/`). */
  readonly apiBase: string;
  /** Active resolved BCP-47 locale synchronized from the Studio I18nProvider. */
  readonly locale?: string;
  /** Whether this view owns `document.title` (false when embedded inside Unified Studio App). */
  readonly manageDocumentTitle?: boolean;
  /** Whether this keep-alive workspace pane is currently active/visible. */
  readonly active?: boolean;
  /** Current system Hypit Account projection from ApplicationHost. */
  readonly account?: ApplicationAccountProjection;
  /** Configured BYOK explicit override rules from ApplicationHost. */
  readonly byok?: readonly ApplicationByokOverride[];
  /** Trigger system Hypit Account sign-in directly from Canvas generation controls. */
  readonly onSignIn?: () => void;
};

export function CanvasWorkspace({
  apiBase,
  locale: localeProp,
  manageDocumentTitle = false,
  active = true,
  account,
  byok = [],
  onSignIn,
}: CanvasWorkspaceProps) {
  const contextLocale = useLocale();
  const locale = localeProp ?? contextLocale;
  const t = useCanvasT();
  const { board, catalog, busy, notice } = useCanvasSession();
  const appliedLocale = useRef(locale);
  const appliedAccountStatus = useRef(account?.status);

  useEffect(() => {
    if (locale !== undefined) {
      const resolved = syncActiveLocale(locale);
      ensureCanvasLocaleLoaded(resolved);
    }
    configureCanvasSession({
      apiBase,
      manageDocumentTitle,
    });
    appliedLocale.current = locale;
    return startSession();
  }, [apiBase, manageDocumentTitle]);

  useEffect(() => {
    if (locale === undefined || locale === appliedLocale.current) return;
    appliedLocale.current = locale;
    const resolved = syncActiveLocale(locale);
    ensureCanvasLocaleLoaded(resolved);
    void refreshCatalog().catch(() => undefined);
  }, [locale]);

  useEffect(() => {
    if (account?.status === appliedAccountStatus.current) return;
    appliedAccountStatus.current = account?.status;
    void refreshCatalog().catch(() => undefined);
  }, [account?.status]);

  const appContext = useMemo(() => ({
    ...(account === undefined ? {} : { account }),
    byok,
    ...(onSignIn === undefined ? {} : { onSignIn }),
  }), [account, byok, onSignIn]);

  return (
    <CanvasAppContext.Provider value={appContext}>
      <div className="canvas-workspace-host" data-locale={locale}>
        <MotionConfig reducedMotion="user">
          {board && catalog ? (
            <CanvasBoard
              key={`${apiBase}:${board.document.id}`}
              board={board.document}
              revision={board.revision}
              catalog={catalog}
              busy={busy}
              active={active}
            />
          ) : !notice.problem && (
            <div className="canvas-loading" role="status" aria-label={t("workspace.opening")}>
              <LoaderCircle size={22} />
            </div>
          )}
          <Notice
            message={active ? notice.message : undefined}
            kind={notice.problem ? "error" : "status"}
            closeLabel={t("workspace.dismissNotice")}
            onClose={() => notify("")}
          />
        </MotionConfig>
      </div>
    </CanvasAppContext.Provider>
  );
}

export default CanvasWorkspace;
