import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useRef } from "react";
import { useNleT } from "./i18n.js";
import type { ComponentConflict } from "./useCatalogAndMediaActions.js";

/** Asks whether a component copy that the project already has stays or is replaced by the one of the Pack. */
export function ComponentConflictDialog({ conflict, onClose }: {
  readonly conflict: ComponentConflict | undefined;
  readonly onClose: () => void;
}) {
  const t = useNleT();
  const last = useRef(conflict);
  // The text stays while the dialog fades out.
  if (conflict !== undefined) last.current = conflict;
  const shown = last.current;
  return <AlertDialog.Root open={conflict !== undefined} onOpenChange={open => { if (!open) onClose(); }}>
    <AlertDialog.Portal><AlertDialog.Backdrop className="studio-dialog-backdrop"/>
      <AlertDialog.Popup className="studio-dialog nle-editor-dialog">
        <AlertDialog.Title>{t("bin.packConflict.title")}</AlertDialog.Title>
        <AlertDialog.Description>{t("bin.packConflict.body", { name: shown?.title ?? "" })}</AlertDialog.Description>
        <footer>
          <AlertDialog.Close className="button">{t("common.cancel")}</AlertDialog.Close>
          {shown?.onKeep !== undefined && <AlertDialog.Close className="button" onClick={shown.onKeep}>{t("bin.packConflict.keep")}</AlertDialog.Close>}
          <AlertDialog.Close className="button neutral-primary" onClick={() => shown?.onReplace()}>{t("bin.packConflict.replace")}</AlertDialog.Close>
        </footer>
      </AlertDialog.Popup>
    </AlertDialog.Portal>
  </AlertDialog.Root>;
}
