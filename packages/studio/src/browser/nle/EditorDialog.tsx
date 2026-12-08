import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useState, type ReactElement } from "react";
import { useNleT } from "./i18n.js";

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
      <Dialog.Popup className="studio-dialog nle-editor-dialog">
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
  const [width, setWidth] = useState(canvas?.width ?? 1920);
  const [height, setHeight] = useState(canvas?.height ?? 1080);
  return <form onSubmit={event => {
    event.preventDefault();
    if (name.trim()) onSubmit(name.trim(), canvas ? { width, height } : undefined);
  }}>
    <label>{t("settings.name")}<input autoFocus required value={name} onChange={event => setName(event.target.value)} onFocus={event => event.target.select()}/></label>
    {canvas && <div className="studio-dialog-size">
      <label>{t("settings.canvasWidth")}<input type="number" min={1} required value={width} onChange={event => setWidth(Number(event.target.value))}/></label>
      <label>{t("settings.canvasHeight")}<input type="number" min={1} required value={height} onChange={event => setHeight(Number(event.target.value))}/></label>
    </div>}
    <footer>
      <Dialog.Close className="button">{t("common.cancel")}</Dialog.Close>
      <button type="submit" className="button neutral-primary">{t("common.confirm")}</button>
    </footer>
  </form>;
}
