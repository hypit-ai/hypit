import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { MotionConfig } from "motion/react";
import { LoaderCircle } from "lucide-react";
import type { SurfaceFocusTarget } from "@hypit/application/bridge";
import type { ApplicationAccountProjection } from "../api.js";
import { CanvasAppContext } from "./appContext.js";
import { CanvasBoard } from "./board.js";
import { syncActiveLocale, useLocale } from "../shared/i18n.js";
import { ensureCanvasLocaleLoaded, useCanvasT } from "./i18n.js";
import { CanvasSessionContext, createCanvasSessionClient } from "./session.js";
import { Notice } from "../shared/Notice.js";
import "./style.css";

export type CanvasWorkspaceProps = {
  /** Project ID owned by the active Unified Studio workspace. */
  readonly projectId: string;
  /** Base URL for the attached Canvas Product Session (e.g. `/sessions/<handle>/`). */
  readonly apiBase: string;
  /** Active resolved BCP-47 locale synchronized from the Studio I18nProvider. */
  readonly locale?: string;
  /** Whether this view owns `document.title` (false when embedded inside Unified Studio App). */
  readonly manageDocumentTitle?: boolean;
  /** Whether this keep-alive workspace pane is currently active/visible. */
  readonly active?: boolean;
  /** Whether the browser tab / embedded surface currently holds window focus. */
  readonly windowFocused?: boolean;
  /** Optional navigation focus target from `shell.navigate`. */
  readonly pendingFocus?: { readonly token: number; readonly focus: SurfaceFocusTarget };
  /** Current system Hypit Account projection from ApplicationHost. */
  readonly account?: ApplicationAccountProjection;
  /** Trigger system Hypit Account sign-in directly from Canvas generation controls. */
  readonly onSignIn?: () => void;
};

export function CanvasWorkspace({
  projectId,
  apiBase,
  locale: localeProp,
  manageDocumentTitle = false,
  active = true,
  windowFocused = true,
  pendingFocus,
  account,
  onSignIn,
}: CanvasWorkspaceProps) {
  const client = useMemo(
    () => createCanvasSessionClient({ projectId, apiBase, manageDocumentTitle }),
    [projectId, apiBase, manageDocumentTitle],
  );
  const contextLocale = useLocale();
  const locale = localeProp ?? contextLocale;
  const t = useCanvasT();
  const { board, catalog, busy, notice } = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const appliedLocale = useRef(locale);
  const accountKey = JSON.stringify([account?.status, account?.profile?.id, account?.expiresAt, account?.balance?.updatedAt]);
  const appliedAccount = useRef(accountKey);

  useEffect(() => {
    if (locale !== undefined) {
      const resolved = syncActiveLocale(locale);
      ensureCanvasLocaleLoaded(resolved);
    }
    appliedLocale.current = locale;
    return client.start();
  }, [client]);

  useEffect(() => {
    if (locale === undefined || locale === appliedLocale.current) return;
    appliedLocale.current = locale;
    const resolved = syncActiveLocale(locale);
    ensureCanvasLocaleLoaded(resolved);
    void client.refreshCatalog().catch(() => undefined);
  }, [client, locale]);

  useEffect(() => {
    if (accountKey === appliedAccount.current) return;
    appliedAccount.current = accountKey;
    void client.refreshCatalog().catch(() => undefined);
  }, [client, accountKey]);

  const appContext = useMemo(() => ({
    ...(account === undefined ? {} : { account }),
    ...(onSignIn === undefined ? {} : { onSignIn }),
  }), [account, onSignIn]);

  return (
    <CanvasSessionContext.Provider value={client}>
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
                windowFocused={windowFocused}
                {...(pendingFocus === undefined ? {} : { pendingFocus })}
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
              onClose={() => client.notify("")}
            />
          </MotionConfig>
        </div>
      </CanvasAppContext.Provider>
    </CanvasSessionContext.Provider>
  );
}

export default CanvasWorkspace;
