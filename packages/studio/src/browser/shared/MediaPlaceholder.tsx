/** Flat tonal gradient stand-in when a project does not yet have a rendered cover image. */
export const MEDIA_TONES = [
  "sky",
  "slate",
  "mist",
  "ember",
  "moss",
  "sand",
  "rose",
  "plum",
] as const;

export type MediaTone = (typeof MEDIA_TONES)[number];

/** Deterministic tonal stand-in derived from a project identifier. */
export function toneForId(id: string): MediaTone {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
  }
  return MEDIA_TONES[Math.abs(hash) % MEDIA_TONES.length]!;
}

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
