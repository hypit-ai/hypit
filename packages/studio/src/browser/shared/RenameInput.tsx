import { useRef, type Ref } from "react";

/** Rename in place: Enter or leaving the field saves the name, Escape cancels. */
export function RenameInput(props: {
  readonly ref: Ref<HTMLInputElement>;
  readonly value: string;
  readonly label: string;
  readonly onCommit: (name: string) => void;
  readonly onCancel: () => void;
}) {
  const cancelled = useRef(false);
  return (
    <input
      ref={props.ref}
      className="project-card-name project-card-rename"
      defaultValue={props.value}
      autoFocus
      aria-label={props.label}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === "Escape") {
          event.stopPropagation();
          cancelled.current = true;
          props.onCancel();
        }
      }}
      onBlur={(event) => {
        if (!cancelled.current) props.onCommit(event.currentTarget.value);
      }}
    />
  );
}
