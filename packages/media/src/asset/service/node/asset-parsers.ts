import { basename, extname } from "node:path";
import type {
  ProjectDataAssetMetadata,
  ProjectFontAssetMetadata,
  ProjectLottieAssetMetadata,
  ProjectLutAssetMetadata,
  ProjectModel3dAssetMetadata,
  ProjectProductionAssetKind,
} from "../types.js";

export type ProductionAssetTypeInfo = {
  readonly kind: ProjectProductionAssetKind;
  readonly mediaType: string;
  readonly extension: string;
};

const productionExtensions: Readonly<Record<string, { readonly kind: ProjectProductionAssetKind; readonly mediaType: string }>> = {
  ".cube": { kind: "lut", mediaType: "application/x-cube-lut" },
  ".woff2": { kind: "font", mediaType: "font/woff2" },
  ".woff": { kind: "font", mediaType: "font/woff" },
  ".ttf": { kind: "font", mediaType: "font/ttf" },
  ".otf": { kind: "font", mediaType: "font/otf" },
  ".lottie": { kind: "lottie", mediaType: "application/json" },
  ".glb": { kind: "model-3d", mediaType: "model/gltf-binary" },
  ".gltf": { kind: "model-3d", mediaType: "model/gltf+json" },
  ".json": { kind: "data", mediaType: "application/json" },
  ".csv": { kind: "data", mediaType: "text/csv" },
  ".srt": { kind: "data", mediaType: "application/x-subrip" },
  ".vtt": { kind: "data", mediaType: "text/vtt" },
};

export function splitAssetExtension(fileName: string): { readonly stem: string; readonly extension: string } {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".lottie.json")) {
    return { stem: fileName.slice(0, -".lottie.json".length), extension: fileName.slice(-".lottie.json".length) };
  }
  const ext = extname(fileName);
  return { stem: ext.length > 0 ? fileName.slice(0, -ext.length) : fileName, extension: ext };
}

export function classifyProductionAssetFile(filePath: string): ProductionAssetTypeInfo | undefined {
  const name = basename(filePath).toLowerCase();
  if (name.startsWith(".")) return undefined;
  if (name.endsWith(".lottie.json")) {
    return { kind: "lottie", mediaType: "application/json", extension: ".lottie.json" };
  }
  const ext = extname(name);
  const matched = productionExtensions[ext];
  if (matched === undefined) return undefined;
  return { ...matched, extension: ext };
}

export function parseLutAssetMetadata(bytes: Uint8Array): ProjectLutAssetMetadata {
  // Scan only header lines (first 16 KiB is always enough for TITLE / LUT_3D_SIZE).
  const text = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.byteLength, 16 * 1024)));
  let size: number | undefined;
  let title: string | undefined;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const titleMatch = /^TITLE\s+"([^"]*)"/u.exec(line);
    if (titleMatch !== null) {
      const candidate = titleMatch[1]!.trim();
      if (candidate.length > 0) title = candidate;
      continue;
    }
    const sizeMatch = /^LUT_3D_SIZE\s+(\d+)/u.exec(line);
    if (sizeMatch !== null) {
      const parsed = Number(sizeMatch[1]);
      if (Number.isInteger(parsed) && parsed >= 2 && parsed <= 129) size = parsed;
      break;
    }
    if (/^[+-]?(?:\d|\.)/u.test(line)) break;
  }
  if (size === undefined) throw new Error("LUT file is missing a valid LUT_3D_SIZE header.");
  return { size, ...(title === undefined ? {} : { title }) };
}

function readOpenTypeFamilyName(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength < 12) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sfnt = view.getUint32(0, false);
  // TrueType (0x00010000), OpenType CFF ("OTTO"), or Apple TrueType ("true")
  if (sfnt !== 0x00010000 && sfnt !== 0x4f54544f && sfnt !== 0x74727565) return undefined;
  const numTables = view.getUint16(4, false);
  if (bytes.byteLength < 12 + numTables * 16) return undefined;
  let nameOffset = 0;
  let nameLength = 0;
  for (let i = 0; i < numTables; i += 1) {
    const entry = 12 + i * 16;
    if (view.getUint32(entry, false) === 0x6e616d65 /* "name" */) {
      nameOffset = view.getUint32(entry + 8, false);
      nameLength = view.getUint32(entry + 12, false);
      break;
    }
  }
  if (nameOffset === 0 || nameLength < 6 || nameOffset + nameLength > bytes.byteLength) return undefined;
  const count = view.getUint16(nameOffset + 2, false);
  const stringStorage = nameOffset + view.getUint16(nameOffset + 4, false);
  let fallback: string | undefined;
  for (let i = 0; i < count; i += 1) {
    const record = nameOffset + 6 + i * 12;
    if (record + 12 > bytes.byteLength) break;
    const platformId = view.getUint16(record, false);
    const nameId = view.getUint16(record + 6, false);
    if (nameId !== 16 && nameId !== 1) continue;
    const length = view.getUint16(record + 8, false);
    const offset = stringStorage + view.getUint16(record + 10, false);
    if (offset + length > bytes.byteLength || length === 0) continue;
    let decoded: string | undefined;
    if (platformId === 3 || platformId === 0) {
      const chars: number[] = [];
      for (let j = 0; j + 1 < length; j += 2) chars.push(view.getUint16(offset + j, false));
      decoded = String.fromCharCode(...chars).trim();
    } else if (platformId === 1) {
      decoded = new TextDecoder("latin1").decode(bytes.subarray(offset, offset + length)).trim();
    }
    if (!decoded) continue;
    if (nameId === 16) return decoded;
    fallback ??= decoded;
  }
  return fallback;
}

export function parseFontAssetMetadata(extension: string, bytes: Uint8Array): ProjectFontAssetMetadata {
  const format = extension.slice(1) as ProjectFontAssetMetadata["format"];
  const family = format === "ttf" || format === "otf" ? readOpenTypeFamilyName(bytes) : undefined;
  return { format, ...(family === undefined ? {} : { family }) };
}

export function parseLottieAssetMetadata(bytes: Uint8Array): ProjectLottieAssetMetadata {
  const text = new TextDecoder().decode(bytes);
  const parsed = JSON.parse(text) as Readonly<Record<string, unknown>>;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Lottie JSON must be an object.");
  }
  const width = typeof parsed.w === "number" && Number.isFinite(parsed.w) && parsed.w > 0 ? parsed.w : undefined;
  const height = typeof parsed.h === "number" && Number.isFinite(parsed.h) && parsed.h > 0 ? parsed.h : undefined;
  const fps = typeof parsed.fr === "number" && Number.isFinite(parsed.fr) && parsed.fr > 0 ? parsed.fr : undefined;
  const ip = typeof parsed.ip === "number" && Number.isFinite(parsed.ip) ? parsed.ip : 0;
  const op = typeof parsed.op === "number" && Number.isFinite(parsed.op) ? parsed.op : undefined;
  const frames = op !== undefined && op > ip ? op - ip : undefined;
  return {
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(fps === undefined ? {} : { fps }),
    ...(frames === undefined ? {} : { frames }),
  };
}

export function parseModel3dAssetMetadata(extension: string): ProjectModel3dAssetMetadata {
  return { format: extension.slice(1) as ProjectModel3dAssetMetadata["format"] };
}

export function parseDataAssetMetadata(extension: string): ProjectDataAssetMetadata {
  return { format: extension.slice(1) as ProjectDataAssetMetadata["format"] };
}
