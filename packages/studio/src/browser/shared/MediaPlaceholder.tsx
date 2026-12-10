/** The shelf's stand-in for real footage: a flat tone block where a frame would sit. */
export type MediaTone = "rose" | "plum" | "sand" | "moss" | "slate" | "sky" | "ember" | "mist";

export function MediaPlaceholder(props: {
  readonly tone?: MediaTone | undefined;
  readonly className?: string | undefined;
}) {
  const name = props.tone ?? "slate";
  return (
    <span
      className={props.className ? `media-placeholder tone-${name} ${props.className}` : `media-placeholder tone-${name}`}
      aria-hidden="true"
    />
  );
}
