import { Dialog } from "@base-ui/react/dialog";
import type { ReactNode } from "react";

export function StudioDialog({ open, onOpenChange, title, className, children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  className?: string;
  children: ReactNode;
}) {
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Backdrop className="studio-dialog-backdrop"/>
      <Dialog.Popup className={className ? `studio-dialog ${className}` : "studio-dialog"} aria-label={title}>
        {children}
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}
