import { AlertCircle, Info, X } from "lucide-react";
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

export function Notice({ message, kind = "error", children, onClose, closeLabel }: {
  readonly message: string | undefined;
  readonly kind?: "error" | "status";
  readonly children?: ReactNode;
  readonly onClose?: () => void;
  readonly closeLabel?: string;
}) {
  const t = useT();
  const resolvedCloseLabel = closeLabel ?? t("notice.dismiss");
  const reduced = useReducedMotion();
  const host = useContext(NoticeHost);
  const actions = Children.toArray(children);
  const [dismissed, setDismissed] = useState<string>();
  useEffect(() => { setDismissed(undefined); }, [message]);
  const error = kind === "error";
  const Icon = error ? AlertCircle : Info;
  if (!host) return null;
  return createPortal(
    <AnimatePresence>
      {message && dismissed !== message && (
        <motion.div key={message} role={error ? "alert" : "status"}
          className={error ? "region-notice region-notice-error" : "region-notice"} {...enterMotion(reduced)}>
          <Icon size={16} aria-hidden="true"/>
          <div className="region-notice-message">{message}</div>
          {onClose && <button type="button" className="icon-button region-notice-close" aria-label={resolvedCloseLabel}
            onClick={() => { setDismissed(message); onClose(); }}><X size={14}/></button>}
          {actions.length > 0 && <div className="region-notice-actions">{actions}</div>}
        </motion.div>
      )}
    </AnimatePresence>,
    host,
  );
}
