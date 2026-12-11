import {
  PICTURE_ALPHA_MODES,
  PICTURE_COLOR_MATRICES,
  PICTURE_COLOR_PRIMARIES,
  PICTURE_COLOR_RANGES,
  PICTURE_COLOR_TRANSFERS,
  PICTURE_INTERPRETATION_PRESETS,
  type MediaRational,
  type PictureAlphaMode,
  type PictureColorMatrix,
  type PictureColorPrimaries,
  type PictureColorRange,
  type PictureColorTransfer,
  type PictureInterpretationPreset,
} from "../../index.js";
import {
  normalizeMediaAssetDisplayName,
  verifyMediaAssetReference,
  verifyProjectAssetReference,
  type MediaAssetReference,
  type ProjectAssetReference,
} from "../index.js";

/** Non-temporal interpretation overrides applied safely to an existing Media Asset manifest. */
export type ProjectMediaAssetReinterpretPatch = {
  readonly colorPreset?: PictureInterpretationPreset;
  readonly colorPrimaries?: PictureColorPrimaries;
  readonly colorTransfer?: PictureColorTransfer;
  readonly colorMatrix?: PictureColorMatrix;
  readonly colorRange?: PictureColorRange;
  readonly alphaMode?: PictureAlphaMode;
  readonly rotationDegrees?: 0 | 90 | 180 | 270;
  readonly sampleAspectRatio?: MediaRational;
  readonly audioStreamIndex?: number;
};

export type ProjectMediaAssetChange =
  | { readonly kind: "asset.rename"; readonly asset: ProjectAssetReference; readonly displayName: string }
  | { readonly kind: "asset.remove"; readonly asset: ProjectAssetReference }
  | { readonly kind: "asset.reinterpret"; readonly asset: MediaAssetReference; readonly patch: ProjectMediaAssetReinterpretPatch };

export type ProjectMediaAssetEdit = ProjectMediaAssetChange & { readonly expectedGeneration: number };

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

export function readProjectMediaAssetEdit(value: unknown): ProjectMediaAssetEdit {
  const request = value as Partial<ProjectMediaAssetEdit> | null | undefined;
  if (!request
    || (request.kind !== "asset.rename" && request.kind !== "asset.remove" && request.kind !== "asset.reinterpret")
    || typeof request.expectedGeneration !== "number" || !Number.isSafeInteger(request.expectedGeneration)
    || request.expectedGeneration < 0) {
    throw new Error("Project Asset edit is invalid.");
  }
  if (request.kind === "asset.reinterpret") {
    verifyMediaAssetReference(request.asset);
    if (Object.keys(request).length !== 4) {
      throw new Error("Project Media Asset edit fields are invalid.");
    }
    return {
      kind: "asset.reinterpret",
      asset: request.asset,
      expectedGeneration: request.expectedGeneration,
      patch: readProjectMediaAssetReinterpretPatch(request.patch),
    };
  }
  verifyProjectAssetReference(request.asset);
  if (Object.keys(request).length !== (request.kind === "asset.rename" ? 4 : 3)) {
    throw new Error("Project Media Asset edit fields are invalid.");
  }
  const common = { asset: request.asset, expectedGeneration: request.expectedGeneration };
  return request.kind === "asset.rename"
    ? { ...common, kind: request.kind, displayName: normalizeMediaAssetDisplayName(request.displayName) }
    : { ...common, kind: request.kind };
}

export class ProjectMediaAssetRevisionConflict extends Error {
  readonly category = "conflict";
  readonly code = "media-catalog-changed";
  constructor(expected: number, actual: number) {
    super(`Project Media Catalog changed: expected generation ${expected}, found ${actual}.`);
    this.name = "ProjectMediaAssetRevisionConflict";
  }
}
