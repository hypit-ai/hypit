import {
  inferAudiovisualMediaType,
  PICTURE_ALPHA_MODES,
  PICTURE_COLOR_MATRICES,
  PICTURE_COLOR_PRIMARIES,
  PICTURE_COLOR_RANGES,
  PICTURE_COLOR_TRANSFERS,
  PICTURE_INTERPRETATION_PRESETS,
  picturePresetColorSpace,
  resolveMediaAudioStream,
  verifyMediaInterpretation,
  type MediaInterpretation,
  type MediaRational,
  type PictureAlphaMode,
  type PictureColorMatrix,
  type PictureColorPrimaries,
  type PictureColorRange,
  type PictureColorTransfer,
  type PictureInterpretationPreset,
} from "../index.js";
import {
  projectAssetOverridesFormat,
  type MediaAssetReference,
  type ProjectAssetOverridesDocument,
  type ProjectAssetReference,
  type ProjectMediaAssetReinterpretPatch,
} from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function object(value: unknown, subject: string): Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${subject} must be an object.`);
  return value as Record<string, unknown>;
}

function exactFields(value: Record<string, unknown>, allowed: readonly string[], subject: string): void {
  const fields = new Set(allowed);
  for (const name of Object.keys(value)) assert(fields.has(name), `${subject} contains unknown field ${name}.`);
}

export function assertPortableRelativePath(value: unknown, subject: string): asserts value is string {
  assert(typeof value === "string" && value.length > 0, `${subject} must be a non-empty relative path.`);
  assert(!value.includes("\\") && !value.startsWith("/") && !/^[A-Za-z]:/u.test(value),
    `${subject} must use a portable relative path.`);
  const normalized = value.startsWith("./") ? value.slice(2) : value;
  assert(normalized.length > 0 && normalized.split("/").every((part) => part.length > 0 && part !== "." && part !== ".."),
    `${subject} must not contain empty, current or parent segments.`);
}

export function verifyProjectAssetReference(value: unknown): asserts value is ProjectAssetReference {
  const item = object(value, "ProjectAssetReference");
  exactFields(item, ["path"], "ProjectAssetReference");
  assertPortableRelativePath(item.path, "ProjectAssetReference.path");
}

export function verifyMediaAssetReference(value: unknown): asserts value is MediaAssetReference {
  const item = object(value, "MediaAssetReference");
  exactFields(item, ["path"], "MediaAssetReference");
  assertPortableRelativePath(item.path, "MediaAssetReference.path");
  assert(
    inferAudiovisualMediaType(item.path) !== undefined,
    `MediaAssetReference.path (${item.path}) must name a supported audiovisual media file.`,
  );
}

export function normalizeAssetEntryName(value: unknown, subject = "Asset name"): string {
  const name = typeof value === "string" ? value.trim().normalize("NFC") : "";
  assert(
    name.length > 0
      && name.length <= 160
      && !/[/\\\p{Cc}]/u.test(name)
      && name !== "."
      && name !== ".."
      && !name.startsWith("."),
    `${subject} must be 1–160 characters without slashes, control characters, or leading dots.`,
  );
  return name;
}

/** Canonical project-relative folder path, such as `assets` or `assets/shots/scene-1`. */
export function normalizeAssetFolderPath(value: unknown, subject = "Asset folder path"): string {
  assert(typeof value === "string" && value.length > 0, `${subject} must be a non-empty project-relative path.`);
  assert(!value.includes("\\") && !value.startsWith("/") && !value.endsWith("/") && !/^[A-Za-z]:/u.test(value),
    `${subject} must be a canonical portable folder path.`);
  const segments = value.split("/");
  for (const segment of segments) {
    normalizeAssetEntryName(segment, subject);
  }
  return segments.map(segment => segment.normalize("NFC")).join("/");
}

const validPresets = new Set<string>(PICTURE_INTERPRETATION_PRESETS);
const validPrimaries = new Set<string>(PICTURE_COLOR_PRIMARIES);
const validTransfers = new Set<string>(PICTURE_COLOR_TRANSFERS);
const validMatrices = new Set<string>(PICTURE_COLOR_MATRICES);
const validRanges = new Set<string>(PICTURE_COLOR_RANGES);
const validAlphaModes = new Set<string>(PICTURE_ALPHA_MODES);
const validPatchKeys = new Set([
  "colorPreset",
  "colorPrimaries",
  "colorTransfer",
  "colorMatrix",
  "colorRange",
  "alphaMode",
  "rotationDegrees",
  "sampleAspectRatio",
  "audioStreamIndex",
]);

export function readProjectMediaAssetReinterpretPatch(value: unknown): ProjectMediaAssetReinterpretPatch {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Project Media Asset reinterpret patch must be an object.");
  }
  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw).filter(key => raw[key] !== undefined);
  if (keys.length === 0) {
    throw new Error("Project Media Asset reinterpret patch must specify at least one field.");
  }
  for (const key of keys) {
    if (!validPatchKeys.has(key)) {
      throw new Error(`Project Media Asset reinterpret patch contains unknown field ${key}.`);
    }
  }
  const patch: { -readonly [K in keyof ProjectMediaAssetReinterpretPatch]?: ProjectMediaAssetReinterpretPatch[K] } = {};
  if (raw.colorPreset !== undefined) {
    if (typeof raw.colorPreset !== "string" || !validPresets.has(raw.colorPreset)) {
      throw new Error(`Project Media Asset reinterpret colorPreset ${String(raw.colorPreset)} is unsupported.`);
    }
    patch.colorPreset = raw.colorPreset as PictureInterpretationPreset;
  }
  if (raw.colorPrimaries !== undefined) {
    if (typeof raw.colorPrimaries !== "string" || !validPrimaries.has(raw.colorPrimaries)) {
      throw new Error(`Project Media Asset reinterpret colorPrimaries ${String(raw.colorPrimaries)} is unsupported.`);
    }
    patch.colorPrimaries = raw.colorPrimaries as PictureColorPrimaries;
  }
  if (raw.colorTransfer !== undefined) {
    if (typeof raw.colorTransfer !== "string" || !validTransfers.has(raw.colorTransfer)) {
      throw new Error(`Project Media Asset reinterpret colorTransfer ${String(raw.colorTransfer)} is unsupported.`);
    }
    patch.colorTransfer = raw.colorTransfer as PictureColorTransfer;
  }
  if (raw.colorMatrix !== undefined) {
    if (typeof raw.colorMatrix !== "string" || !validMatrices.has(raw.colorMatrix)) {
      throw new Error(`Project Media Asset reinterpret colorMatrix ${String(raw.colorMatrix)} is unsupported.`);
    }
    patch.colorMatrix = raw.colorMatrix as PictureColorMatrix;
  }
  if (raw.colorRange !== undefined) {
    if (typeof raw.colorRange !== "string" || !validRanges.has(raw.colorRange)) {
      throw new Error(`Project Media Asset reinterpret colorRange ${String(raw.colorRange)} is unsupported.`);
    }
    patch.colorRange = raw.colorRange as PictureColorRange;
  }
  if (raw.alphaMode !== undefined) {
    if (typeof raw.alphaMode !== "string" || !validAlphaModes.has(raw.alphaMode)) {
      throw new Error(`Project Media Asset reinterpret alphaMode ${String(raw.alphaMode)} is unsupported.`);
    }
    patch.alphaMode = raw.alphaMode as PictureAlphaMode;
  }
  if (raw.rotationDegrees !== undefined) {
    if (raw.rotationDegrees !== 0 && raw.rotationDegrees !== 90 && raw.rotationDegrees !== 180 && raw.rotationDegrees !== 270) {
      throw new Error("Project Media Asset reinterpret rotationDegrees must be 0, 90, 180, or 270.");
    }
    patch.rotationDegrees = raw.rotationDegrees;
  }
  if (raw.sampleAspectRatio !== undefined) {
    if (raw.sampleAspectRatio === null || typeof raw.sampleAspectRatio !== "object" || Array.isArray(raw.sampleAspectRatio)) {
      throw new Error("Project Media Asset reinterpret sampleAspectRatio must be an object.");
    }
    const sar = raw.sampleAspectRatio as Partial<MediaRational>;
    if (typeof sar.numerator !== "number" || !Number.isSafeInteger(sar.numerator) || sar.numerator < 1
      || typeof sar.denominator !== "number" || !Number.isSafeInteger(sar.denominator) || sar.denominator < 1) {
      throw new Error("Project Media Asset reinterpret sampleAspectRatio must use positive integers.");
    }
    patch.sampleAspectRatio = { numerator: sar.numerator, denominator: sar.denominator };
  }
  if (raw.audioStreamIndex !== undefined) {
    if (typeof raw.audioStreamIndex !== "number" || !Number.isSafeInteger(raw.audioStreamIndex) || raw.audioStreamIndex < 0) {
      throw new Error("Project Media Asset reinterpret audioStreamIndex must be a non-negative integer.");
    }
    patch.audioStreamIndex = raw.audioStreamIndex;
  }
  return patch;
}

export function mergeMediaReinterpretPatch(
  existing: ProjectMediaAssetReinterpretPatch | undefined,
  patch: ProjectMediaAssetReinterpretPatch,
): ProjectMediaAssetReinterpretPatch {
  const merged: { -readonly [K in keyof ProjectMediaAssetReinterpretPatch]?: ProjectMediaAssetReinterpretPatch[K] } = {
    ...(existing === undefined ? {} : structuredClone(existing)),
  };
  if (patch.colorPreset !== undefined) {
    merged.colorPreset = patch.colorPreset;
    if (patch.colorPrimaries === undefined) delete merged.colorPrimaries;
    if (patch.colorTransfer === undefined) delete merged.colorTransfer;
  }
  if (patch.colorPrimaries !== undefined) merged.colorPrimaries = patch.colorPrimaries;
  if (patch.colorTransfer !== undefined) merged.colorTransfer = patch.colorTransfer;
  if (patch.colorMatrix !== undefined) {
    merged.colorMatrix = patch.colorMatrix;
    if (patch.colorRange === undefined && patch.colorMatrix === "rgb") {
      merged.colorRange = "full";
    }
  }
  if (patch.colorRange !== undefined) merged.colorRange = patch.colorRange;
  if (patch.alphaMode !== undefined) merged.alphaMode = patch.alphaMode;
  if (patch.rotationDegrees !== undefined) merged.rotationDegrees = patch.rotationDegrees;
  if (patch.sampleAspectRatio !== undefined) merged.sampleAspectRatio = structuredClone(patch.sampleAspectRatio);
  if (patch.audioStreamIndex !== undefined) merged.audioStreamIndex = patch.audioStreamIndex;
  return readProjectMediaAssetReinterpretPatch(merged);
}

export function applyMediaInterpretationOverride(
  base: MediaInterpretation,
  patch: ProjectMediaAssetReinterpretPatch | undefined,
  pathLabel: string,
): MediaInterpretation {
  if (patch === undefined) return structuredClone(base);
  const hasPicturePatch = patch.colorPreset !== undefined
    || patch.colorPrimaries !== undefined
    || patch.colorTransfer !== undefined
    || patch.colorMatrix !== undefined
    || patch.colorRange !== undefined
    || patch.alphaMode !== undefined
    || patch.rotationDegrees !== undefined
    || patch.sampleAspectRatio !== undefined;
  let nextPicture = base.picture;
  if (hasPicturePatch) {
    if (base.picture === undefined) {
      throw new Error(`Media Asset ${pathLabel} has no Picture stream to reinterpret.`);
    }
    const presetColor = patch.colorPreset === undefined ? undefined : picturePresetColorSpace(patch.colorPreset);
    const curPic = base.picture.interpretation.picture;
    const nextMatrix = patch.colorMatrix ?? curPic.colorMatrix;
    const nextRange = patch.colorRange ?? (nextMatrix === "rgb" ? "full" : curPic.colorRange);
    nextPicture = {
      ...base.picture,
      interpretation: {
        ...base.picture.interpretation,
        ...(patch.rotationDegrees === undefined ? {} : { rotationDegrees: patch.rotationDegrees }),
        ...(patch.sampleAspectRatio === undefined ? {} : { sampleAspectRatio: structuredClone(patch.sampleAspectRatio) }),
        picture: {
          ...curPic,
          colorPrimaries: patch.colorPrimaries ?? presetColor?.colorPrimaries ?? curPic.colorPrimaries,
          colorTransfer: patch.colorTransfer ?? presetColor?.colorTransfer ?? curPic.colorTransfer,
          colorMatrix: nextMatrix,
          colorRange: nextRange,
          alphaMode: patch.alphaMode ?? curPic.alphaMode,
        },
      },
    };
  }
  let nextAudio = base.audio;
  if (patch.audioStreamIndex !== undefined) {
    const selected = resolveMediaAudioStream(base, patch.audioStreamIndex);
    if (selected === undefined) {
      const available = (base.audioStreams ?? (base.audio ? [base.audio] : []))
        .map(stream => stream.streamIndex).join(", ");
      throw new Error(
        `Media Asset ${pathLabel} has no audio stream ${patch.audioStreamIndex}${available ? ` (available: ${available})` : ""}.`,
      );
    }
    nextAudio = structuredClone(selected);
  }
  const next: MediaInterpretation = {
    ...(base.domain === undefined ? {} : { domain: structuredClone(base.domain) }),
    ...(nextPicture === undefined ? {} : { picture: structuredClone(nextPicture) }),
    ...(nextAudio === undefined ? {} : { audio: structuredClone(nextAudio) }),
    ...(base.audioStreams === undefined ? {} : { audioStreams: structuredClone(base.audioStreams) }),
  };
  verifyMediaInterpretation(next);
  return next;
}

export function parseProjectAssetOverrides(source: string | undefined): ProjectAssetOverridesDocument {
  if (source === undefined) {
    return { format: projectAssetOverridesFormat, overrides: {} };
  }
  const document = object(JSON.parse(source), "Project assets.json");
  exactFields(document, ["format", "overrides"], "Project assets.json");
  assert(
    document.format === projectAssetOverridesFormat,
    `Project assets.json format must be ${projectAssetOverridesFormat}.`,
  );
  const rawOverrides = object(document.overrides, "Project assets.json overrides");
  const overrides: Record<string, ProjectMediaAssetReinterpretPatch> = {};
  for (const [path, rawPatch] of Object.entries(rawOverrides)) {
    assertPortableRelativePath(path, `Project assets.json key ${path}`);
    overrides[path] = readProjectMediaAssetReinterpretPatch(rawPatch);
  }
  return { format: projectAssetOverridesFormat, overrides };
}

export function serializeProjectAssetOverrides(document: ProjectAssetOverridesDocument): string {
  const sortedKeys = Object.keys(document.overrides).sort((left, right) => left.localeCompare(right));
  const overrides: Record<string, ProjectMediaAssetReinterpretPatch> = {};
  for (const key of sortedKeys) {
    assertPortableRelativePath(key, `Project assets.json key ${key}`);
    overrides[key] = readProjectMediaAssetReinterpretPatch(document.overrides[key]);
  }
  return `${JSON.stringify({ format: projectAssetOverridesFormat, overrides }, undefined, 2)}\n`;
}
