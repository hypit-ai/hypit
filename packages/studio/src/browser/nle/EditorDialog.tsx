import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { useNleT } from "./i18n.js";
import { CanvasSizeFields } from "./TimelineSettings.js";

type CanvasSize = { readonly width: number; readonly height: number };

type EditorDialogProps = {
  readonly title: string;
  readonly initialName: string;
  readonly canvas?: CanvasSize;
  readonly trigger?: ReactElement;
  readonly onClose?: () => void;
  readonly onSubmit: (name: string, canvas?: CanvasSize) => void;
};

export function EditorDialog({ trigger, onClose, ...editor }: EditorDialogProps) {
  const [open, setOpen] = useState(false);
  useEffect(() => { if (!trigger) setOpen(true); }, [trigger]);
  return <Dialog.Root open={open} onOpenChange={setOpen} onOpenChangeComplete={open => { if (!open) onClose?.(); }}>
    {trigger && <Dialog.Trigger render={trigger}/>}
    <Dialog.Portal>
      <Dialog.Backdrop className="studio-dialog-backdrop"/>
      <Dialog.Popup className={`studio-dialog nle-editor-dialog${editor.canvas ? " nle-canvas-dialog" : ""}`}>
        <Dialog.Title>{editor.title}</Dialog.Title>
        <EditorForm {...editor} onSubmit={(name, size) => {
          editor.onSubmit(name, size);
          setOpen(false);
        }}/>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

function EditorForm({ initialName, canvas, onSubmit }: Pick<EditorDialogProps, "initialName" | "canvas" | "onSubmit">) {
  const t = useNleT();
  const [name, setName] = useState(initialName);
  const [size, setSize] = useState<CanvasSize>(() => canvas ?? { width: 1920, height: 1080 });
  const sizeRef = useRef(size);
  const updateSize = (next: CanvasSize) => {
    sizeRef.current = next;
    setSize(next);
  };
  return <form onSubmit={event => {
    event.preventDefault();
    if (name.trim()) onSubmit(name.trim(), canvas ? sizeRef.current : undefined);
  }}>
    <label>{t("settings.name")}<input autoFocus required value={name} onChange={event => setName(event.target.value)} onFocus={event => event.target.select()}/></label>
    {canvas && <div className="nle-editor-canvas-fields">
      <CanvasSizeFields canvas={size} disabled={false} onCommit={updateSize}/>
    </div>}
    <footer>
      <Dialog.Close className="button">{t("common.cancel")}</Dialog.Close>
      <button type="submit" className="button neutral-primary">{t("common.confirm")}</button>
    </footer>
  </form>;
}
