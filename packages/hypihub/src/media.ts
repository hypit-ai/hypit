import type { MediaKind } from "@hypit/execution/model";

const mimeByFormat: Readonly<Record<MediaKind, Readonly<Record<string, string>>>> = {
  image: {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
  },
  video: {
    mp4: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
  },
  audio: {
    mp3: "audio/mpeg",
    wav: "audio/wav",
    flac: "audio/flac",
    ogg: "audio/ogg",
    opus: "audio/ogg",
    aac: "audio/aac",
    m4a: "audio/mp4",
  },
};

const defaultMime: Readonly<Record<MediaKind, string>> = {
  image: "image/png",
  video: "video/mp4",
  audio: "audio/mpeg",
};

const extensionByMime: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
};

/** Canonical file extension for a MIME media type used in HypiHub upload filenames. */
export function extensionForMediaType(mediaType: string): string {
  const normalized = mediaType.split(";", 1)[0]!.trim().toLowerCase();
  return extensionByMime[normalized] ?? "bin";
}

/** Canonical MIME type for a protocol output format (with optional format or MIME fallback). */
export function mimeForFormat(kind: MediaKind, format?: string, fallback?: string): string {
  const table = mimeByFormat[kind];
  const key = format?.trim().toLowerCase();
  if (key && Object.hasOwn(table, key)) return table[key]!;
  if (fallback !== undefined) {
    const fbKey = fallback.trim().toLowerCase();
    if (Object.hasOwn(table, fbKey)) return table[fbKey]!;
    if (fallback.includes("/")) return fallback;
  }
  return defaultMime[kind];
}
