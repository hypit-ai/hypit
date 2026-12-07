import { useEffect, useRef } from "react";
import { MotionConfig } from "motion/react";
import { LoaderCircle } from "lucide-react";
import { CanvasBoard } from "./board.js";
import { setCanvasLocale, t } from "./locale.js";
import { configureCanvasSession, notify, refreshCatalog, startSession, useCanvasSession } from "./session.js";
import { Notice } from "./ui.js";
import "./style.css";

export type CanvasWorkspaceProps = {
  /** Base URL for the attached Canvas Product Session (e.g. `/sessions/<handle>/`). */
  readonly apiBase: string;
  /** Active application locale synchronized from the Host (`zh-CN` or `en`). */
  readonly locale?: string;
  /** Whether this view owns `document.title` (false when embedded inside Unified Studio App). */
  readonly manageDocumentTitle?: boolean;
};

export function CanvasWorkspace({
  apiBase,
  locale,
  manageDocumentTitle = false,
}: CanvasWorkspaceProps) {
  const { board, catalog, busy, notice } = useCanvasSession();
  const appliedLocale = useRef(locale);

  useEffect(() => {
    if (locale !== undefined) setCanvasLocale(locale);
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
    setCanvasLocale(locale);
    void refreshCatalog().catch(() => undefined);
  }, [locale]);

  return (
    <div className="canvas-workspace-host" data-locale={locale}>
      <MotionConfig reducedMotion="user">
        {board && catalog ? (
          <CanvasBoard
            key={`${apiBase}:${board.document.id}`}
            board={board.document}
            revision={board.revision}
            catalog={catalog}
            busy={busy}
          />
        ) : !notice.problem && (
          <div className="canvas-loading" role="status" aria-label={t("Opening canvas", "正在打开画布")}>
            <LoaderCircle size={22} />
          </div>
        )}
        <Notice {...notice} close={() => notify("")} />
      </MotionConfig>
    </div>
  );
}

export default CanvasWorkspace;
