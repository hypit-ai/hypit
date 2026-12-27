/**
 * Single-source-of-truth MIME <-> extension registry for Hypit audiovisual media and production assets.
 * Pure TypeScript (browser- and Node-safe) owned by `@hypit/media`.
 */

const mediaTypeAliases: Readonly<Record<string, string>> = {
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/mp3": "audio/mpeg",
  "audio/x-flac": "audio/flac",
  "audio/x-m4a": "audio/mp4",
  "audio/x-aiff": "audio/aiff",
  "image/jpg": "image/jpeg",
  "video/x-m4v": "video/mp4",
};

const audiovisualTypesByExtension: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".ts": "video/mp2t",
  ".m2ts": "video/mp2t",
  ".mts": "video/mp2t",
  ".avi": "video/x-msvideo",
  ".mpg": "video/mpeg",
  ".mpeg": "video/mpeg",
  ".flv": "video/x-flv",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".exr": "image/x-exr",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".bmp": "image/bmp",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".opus": "audio/opus",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
};

const productionAndRuntimeTypesByExtension: Readonly<Record<string, string>> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".cube": "application/x-cube-lut",
  ".lottie": "application/json",
  ".csv": "text/csv",
  ".srt": "application/x-subrip",
  ".vtt": "text/vtt",
};

const canonicalExtensionByMediaType: Readonly<Record<string, string>> = {
  // Video
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-matroska": "mkv",
  "video/mp2t": "ts",
  "video/x-msvideo": "avi",
  "video/mpeg": "mpg",
  "video/x-flv": "flv",
  // Image
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "image/x-exr": "exr",
  "image/tiff": "tiff",
  "image/bmp": "bmp",
  // Audio
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
  "audio/opus": "opus",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/ogg": "ogg",
  "audio/aiff": "aiff",
  // Non-audiovisual production and runtime assets
  "application/x-cube-lut": "cube",
  "font/woff2": "woff2",
  "font/woff": "woff",
  "font/ttf": "ttf",
  "font/otf": "otf",
  "model/gltf-binary": "glb",
  "model/gltf+json": "gltf",
  "application/json": "json",
  "text/csv": "csv",
  "application/x-subrip": "srt",
  "text/vtt": "vtt",
  "text/javascript": "mjs",
  "application/wasm": "wasm",
  "text/html": "html",
  "text/plain": "txt",
};

function fileExtensionLower(filePath: string): string {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  const name = slash === -1 ? filePath : filePath.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name.slice(dot).toLowerCase();
}

/** Normalize a MIME type (strip parameters, lowercase, and resolve common aliases such as `audio/x-wav`). */
export function normalizeMediaType(mediaType: string): string {
  const base = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaTypeAliases[base] ?? base;
}

/** Whether a MIME type belongs to an audiovisual media family (`image/*`, `video/*`, `audio/*`). */
export function isAudiovisualMediaType(mediaType: string): boolean {
  const normalized = normalizeMediaType(mediaType);
  return normalized.startsWith("image/") || normalized.startsWith("video/") || normalized.startsWith("audio/");
}

/** Infer a supported audiovisual MIME type from a filename or path, or `undefined` if unrecognized. */
export function inferAudiovisualMediaType(filePath: string): string | undefined {
  return audiovisualTypesByExtension[fileExtensionLower(filePath)];
}

/** Infer a supported audiovisual MIME type from a file path, throwing if unsupported. */
export function mediaTypeFromFile(filePath: string): string {
  const mediaType = inferAudiovisualMediaType(filePath);
  if (mediaType === undefined) {
    throw new Error(`Cannot infer a supported media type for ${filePath}.`);
  }
  return mediaType;
}

/** Infer any supported audiovisual, production, or runtime resource MIME type from a filename or path. */
export function inferResourceMediaType(filePath: string): string | undefined {
  const ext = fileExtensionLower(filePath);
  return audiovisualTypesByExtension[ext] ?? productionAndRuntimeTypesByExtension[ext];
}

/** HTTP Content-Type header value (including UTF-8 charset for text/JSON) for any local staged or served resource path. */
export function httpContentTypeForPath(filePath: string): string {
  const mediaType = inferResourceMediaType(filePath) ?? "application/octet-stream";
  if (mediaType.startsWith("text/") || mediaType === "application/json") {
    return `${mediaType}; charset=utf-8`;
  }
  return mediaType;
}

export type ClassifiedProjectAssetKind =
  | "video"
  | "image"
  | "audio"
  | "lut"
  | "font"
  | "lottie"
  | "model-3d"
  | "data";

export type ClassifiedProjectAssetFile = {
  readonly kind: ClassifiedProjectAssetKind;
  readonly mediaType: string;
  readonly extension: string;
};

const productionAssetKindByExtension: Readonly<Record<string, Exclude<ClassifiedProjectAssetKind, "video" | "image" | "audio">>> = {
  ".cube": "lut",
  ".woff2": "font",
  ".woff": "font",
  ".ttf": "font",
  ".otf": "font",
  ".lottie": "lottie",
  ".glb": "model-3d",
  ".gltf": "model-3d",
  ".json": "data",
  ".csv": "data",
  ".srt": "data",
  ".vtt": "data",
};

/**
 * Single-source-of-truth classifier for all 8 supported Hypit Project Asset kinds
 * (`video`, `image`, `audio`, `lut`, `font`, `lottie`, `model-3d`, `data`).
 */
export function classifyProjectAssetFile(filePath: string): ClassifiedProjectAssetFile | undefined {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  const name = (slash === -1 ? filePath : filePath.slice(slash + 1)).toLowerCase();
  if (name.length === 0 || name.startsWith(".")) return undefined;
  if (name.endsWith(".lottie.json")) {
    return { kind: "lottie", mediaType: "application/json", extension: ".lottie.json" };
  }
  const ext = fileExtensionLower(name);
  if (ext.length === 0) return undefined;
  const prodKind = productionAssetKindByExtension[ext];
  if (prodKind !== undefined) {
    return {
      kind: prodKind,
      mediaType: productionAndRuntimeTypesByExtension[ext] ?? "application/octet-stream",
      extension: ext,
    };
  }
  const av = audiovisualTypesByExtension[ext];
  if (av !== undefined) {
    if (av.startsWith("video/")) return { kind: "video", mediaType: av, extension: ext };
    if (av.startsWith("audio/")) return { kind: "audio", mediaType: av, extension: ext };
    if (av.startsWith("image/")) return { kind: "image", mediaType: av, extension: ext };
  }
  return undefined;
}

/** Canonical filename suffix (without leading dot) for a supported audiovisual or production asset MIME type. */
export function mediaFileExtension(mediaType: string): string | undefined {
  return canonicalExtensionByMediaType[normalizeMediaType(mediaType)];
}
