import { useRef, useState, type FormEvent } from "react";
import { useI18n } from "../shared/i18n.js";
import { StudioDialog } from "../shared/StudioDialog.js";
import { redeemCode } from "./api.js";
import { errorCode, errorText } from "./errors.js";
import { DialogHeader, FieldErrors } from "./fields.js";
import { useCommunityT } from "./i18n.js";

/** Unlocks a Pack with a code. The code decides which Pack that is. */
export function RedeemCodeDialog({ open, onClose, onRedeemed }: {
  readonly open: boolean;
  readonly onClose: () => void;
  /** `isOpen` is false when the window was closed before the answer arrived. */
  readonly onRedeemed: (packId: string, isOpen: boolean) => void;
}) {
  const t = useCommunityT();
  const { t: base } = useI18n();
  const openRef = useRef(open);
  openRef.current = open;
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const redeem = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || code.trim().length === 0) return;
    setBusy(true);
    setError(undefined);
    try {
      const { packId } = await redeemCode(code.trim());
      onRedeemed(packId, openRef.current);
    } catch (failure) {
      setError(errorCode(failure) === "not_found" ? t("error.codeNotFound") : errorText(failure, t));
    } finally {
      setBusy(false);
    }
  };

  const title = base("account.redeemCode");
  return (
    <StudioDialog open={open} title={title} className="studio-modal is-form" onOpenChange={next => { if (!next) onClose(); }}>
      <DialogHeader title={title} onClose={onClose}/>
      <form onSubmit={event => void redeem(event)}>
        <div className="studio-modal-body">
          <div className="studio-field" data-invalid={error !== undefined || undefined}>
            <input className="settings-mono-input" value={code} disabled={busy} autoFocus spellCheck={false} autoComplete="off"
              aria-label={t("install.code")} placeholder={t("install.code")} onChange={event => setCode(event.target.value)}/>
            <FieldErrors messages={error === undefined ? [] : [error]}/>
          </div>
        </div>
        <footer className="studio-modal-footer">
          <button type="button" className="studio-btn-secondary" onClick={onClose}>{base("common.cancel")}</button>
          <button type="submit" className="studio-btn-primary" disabled={busy || code.trim().length === 0}>{t("install.redeem")}</button>
        </footer>
      </form>
    </StudioDialog>
  );
}
