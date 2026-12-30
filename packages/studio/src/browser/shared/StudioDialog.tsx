import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useState, type ReactNode } from "react";

export function StudioDialog({ open, onOpenChange, title, className, children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  className?: string;
  children: ReactNode;
}) {
  // Opening after the first render lets a dialog that is mounted open play its entrance too.
  const [shown, setShown] = useState(false);
  useEffect(() => { setShown(open); }, [open]);
  return <Dialog.Root open={shown} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Backdrop className="studio-dialog-backdrop"/>
      <Dialog.Popup className={className ? `studio-dialog ${className}` : "studio-dialog"} aria-label={title}>
        {children}
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}
