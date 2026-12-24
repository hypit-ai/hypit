import { AlertCircle, Check, Info, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { createPortal } from "react-dom";
import { Children, createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useT } from "./i18n.js";
import { enterMotion } from "./motion.js";
import "./notifications.css";

const NoticeHost = createContext<HTMLDivElement | null>(null);

export function NotificationScope({ children }: { readonly children: ReactNode }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  return <NoticeHost.Provider value={host}>{children}<div ref={setHost} className="region-notices"/></NoticeHost.Provider>;
}

export function Notice({ message, kind = "error", noticeKey, children, onClose, closeLabel }: {
  readonly message: string | undefined;
  readonly kind?: "error" | "status" | "success";
  readonly noticeKey?: string | number | undefined;
  readonly children?: ReactNode;
  readonly onClose?: () => void;
  readonly closeLabel?: string;
}) {
  const t = useT();
  const resolvedCloseLabel = closeLabel ?? t("notice.dismiss");
  const reduced = useReducedMotion();
  const host = useContext(NoticeHost);
  const actions = Children.toArray(children);
  const identity = noticeKey ?? message;
  const [dismissed, setDismissed] = useState<string | number>();
  useEffect(() => { setDismissed(undefined); }, [identity]);
  const error = kind === "error";
  const success = kind === "success";
  const Icon = error ? AlertCircle : success ? Check : Info;
  if (!host) return null;
  return createPortal(
    <AnimatePresence>
      {message && dismissed !== identity && (
        <motion.div key={String(identity)} role={error ? "alert" : "status"}
          className={error ? "region-notice region-notice-error" : success ? "region-notice region-notice-success" : "region-notice"} {...enterMotion(reduced)}>
          <Icon size={16} aria-hidden="true"/>
          <div className="region-notice-message">{message}</div>
          {onClose && <button type="button" className="icon-button region-notice-close" aria-label={resolvedCloseLabel}
            onClick={() => { setDismissed(identity); onClose(); }}><X size={14}/></button>}
          {actions.length > 0 && <div className="region-notice-actions">{actions}</div>}
        </motion.div>
      )}
    </AnimatePresence>,
    host,
  );
}
