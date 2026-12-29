import { classifyProjectAssetFile } from "@hypit/media";
import { HypitError } from "./errors.js";
import { assertNpmPackageName } from "./manifest.js";

export const packManifestFormat = "hypit.pack.v1" as const;
export const packsIndexFormat = "hypit.packs-index.v1" as const;
export const packDisplayFormat = "hypit.pack-display.v1" as const;

export const maxPackIdLength = 64 as const;
export const maxPackWaveformSamples = 256 as const;

/** Platform / route / reserved namespaces forbidden from published Pack registration. */
export const reservedPackNamespaces: ReadonlySet<string> = new Set([
  "local",
  "my",
  "core",
  "official",
  "system",
  "admin",
  "api",
  "cdn",
  "app",
  "studio",
  "packs",
  "shelf",
  "discover",
  "models",
  "install",
  "adopt",
  "assets",
  "components",
  "public",
  "private",
  "protected",
  "hypihub",
  "hypit-ai",
  "hypit-library",
]);

const packNamespacePattern = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])$/u;
const packSlugPattern = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])$/u;
const packComponentSlugPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

export const packComponentEntryCandidates = [
  "src/hypit.tsx",
  "src/hypit.ts",
  "hypit.tsx",
  "hypit.ts",
  "dist/hypit.js",
  "dist/hypit.mjs",
  "hypit.js",
  "hypit.mjs",
  "index.tsx",
  "index.ts",
  "index.mjs",
  "index.js",
] as const;

export const packComponentBrowserEntryCandidates = [
  "src/scene.tsx",
  "src/scene.ts",
  "scene.tsx",
  "scene.ts",
  "scene.mjs",
  "scene.js",
  "src/client.tsx",
  "src/client.ts",
  "dist/client.mjs",
  "dist/client.js",
  "client.tsx",
  "client.ts",
  "client.mjs",
  "client.js",
] as const;

function assertPackValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new HypitError("invalid-request", "invalid-pack-id", message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAbsoluteFilePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value);
}

export function resolvePackUrl(raw: string, baseUrl: string | undefined): string {
  const trimmed = raw.trim();
  if (
    trimmed.startsWith("http://")
    || trimmed.startsWith("https://")
    || trimmed.startsWith("file://")
  ) {
    return trimmed;
  }
  if (baseUrl !== undefined) {
    const isHttpBase = baseUrl.startsWith("http://") || baseUrl.startsWith("https://");
    if (isHttpBase || !isAbsoluteFilePath(trimmed)) {
      try {
        return new URL(trimmed, baseUrl).href;
      } catch {
        // Keep raw path when baseUrl is not a valid URL.
      }
    }
  }
  return trimmed;
}

export function parsePackId(value: string): { readonly namespace: string; readonly slug: string } | undefined {
  if (value.length === 0 || value.length > maxPackIdLength) return undefined;
  const dot = value.indexOf(".");
  if (dot <= 0 || dot !== value.lastIndexOf(".")) return undefined;
  const namespace = value.slice(0, dot);
  const slug = value.slice(dot + 1);
  if (!packNamespacePattern.test(namespace) || !packSlugPattern.test(slug)) return undefined;
  if (namespace.includes("--") || slug.includes("--")) return undefined;
  return { namespace, slug };
}

export function isValidPackId(value: string): boolean {
  return parsePackId(value) !== undefined;
}

export function isValidRemotePackId(value: string): boolean {
  const parsed = parsePackId(value);
  return parsed !== undefined && !reservedPackNamespaces.has(parsed.namespace);
}

export function assertPackId(value: unknown, label = "Pack id"): asserts value is string {
  assertPackValid(
    typeof value === "string" && isValidPackId(value),
    `${label} must be a valid "<namespace>.<slug>" Pack ID (max ${maxPackIdLength} chars).`,
  );
}

export function assertRemotePackId(value: unknown, label = "Pack id"): asserts value is string {
  assertPackId(value, label);
  assertPackValid(
    isValidRemotePackId(value),
    `${label} "${value}" uses a reserved namespace.`,
  );
}

export function isValidPackComponentSlug(value: string): boolean {
  return packComponentSlugPattern.test(value);
}

export function assertPackComponentSlug(value: unknown, label = "Pack component slug"): asserts value is string {
  assertPackValid(typeof value === "string" && isValidPackComponentSlug(value), `${label} is invalid.`);
}

export function packComponentPackageName(packId: string, slug: string): string {
  assertPackId(packId, "Pack id");
  assertPackComponentSlug(slug, "Pack component slug");
  return `@${packId}/${slug}`;
}

export function parsePackPackageName(
  packageName: string,
): { readonly packId: string; readonly slug: string } | undefined {
  if (!packageName.startsWith("@")) return undefined;
  const slash = packageName.indexOf("/");
  if (slash <= 1 || slash === packageName.length - 1) return undefined;
  const packId = packageName.slice(1, slash);
  const slug = packageName.slice(slash + 1);
  if (!isValidPackId(packId) || !isValidPackComponentSlug(slug)) return undefined;
  return { packId, slug };
}

/** Deterministic project-relative destination path for an adopted Pack component (`components/packs/<packId>/<slug>[ext]`). */
export function packComponentAdoptedPath(packId: string, slug: string, fileExtension = ""): string {
  assertPackId(packId, "Pack id");
  assertPackComponentSlug(slug, "Pack component slug");
  return `components/packs/${packId}/${slug}${fileExtension}`;
}

/** Validate and normalize a clean Pack-relative asset path under `assets/` (no leading `/`, `assets/`, `..`, `:`, or dotfiles). */
export function normalizePackAssetRelPath(raw: unknown, label = "Pack asset path"): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(`${label} must be a non-empty relative path.`);
  }
  const normalized = raw.trim().replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (
    normalized.startsWith("/")
    || normalized.startsWith("assets/")
    || normalized.includes(":")
    || segments.some(seg => seg.length === 0 || seg === "." || seg === ".." || seg.startsWith("."))
  ) {
    throw new Error(`${label} must be a clean Pack-relative asset path without "assets/", ".." or ":": "${raw}".`);
  }
  return segments.join("/");
}

/** Deterministic project-relative destination path for an adopted Pack asset (`assets/packs/<packId>/<relPath>`). */
export function packAssetAdoptedPath(packId: string, relPath: string): string {
  const normalized = relPath.trim().replaceAll("\\", "/").replace(/^\/+/u, "");
  return `assets/packs/${packId}/${normalized}`;
}

export function packCardKey(packId: string, cardId: string): string {
  return `${packId}:${cardId}`;
}

export const packAssetKinds = [
  "video",
  "image",
  "audio",
  "lut",
  "font",
  "lottie",
  "model-3d",
  "data",
] as const;

export type PackAssetKind = typeof packAssetKinds[number];

export const packEntitlements = ["login", "claim", "pro", "restricted"] as const;
export type PackEntitlement = typeof packEntitlements[number];

export type PackLocalizedText = string | Readonly<Record<string, string>>;

export type PackAuthor = {
  readonly name: string;
  readonly handle?: string;
  readonly url?: string;
};

/** Pure identity and engine compatibility manifest (`pack.json`, 6 fields, no Pack-level SemVer). */
export type PackManifest = {
  readonly format: typeof packManifestFormat;
  readonly id: string;
  readonly title: PackLocalizedText;
  readonly description?: PackLocalizedText;
  readonly author?: PackAuthor;
  readonly minEngineVersion?: string;
};

export type PackSlotsSummary = {
  readonly hasSkill: boolean;
  readonly hasComponents: boolean;
  readonly hasAssets: boolean;
  readonly hasTimeline: boolean;
  readonly hasCanvas: boolean;
  readonly hasScripts: boolean;
  readonly componentCount: number;
  readonly assetCount: number;
};

/** Direct audiovisual asset kinds permitted on public display / curation asset cards. */
export const packCardAssetKinds = ["video", "image", "audio"] as const;
export type PackCardAssetKind = typeof packCardAssetKinds[number];

/** Public visual preview for image/video asset cards and Offering cards. */
export type PackVisualPreview = {
  readonly poster?: string;
  readonly motion?: string;
};

/** Public preview for audio asset cards: static normalized [0, 1] peak samples and optional public audition clip URL. */
export type PackAudioPreview = {
  readonly waveform?: readonly number[];
  readonly audio?: string;
};

export type PackCardPreview = PackVisualPreview | PackAudioPreview;

type PackCardBase = {
  readonly id: string;
  readonly packId: string;
  readonly title: PackLocalizedText;
  readonly description?: PackLocalizedText;
};

/** Product-neutral Offering display card referencing `@<packId>/<slug>#<offering>`. */
export type PackOfferingCard = PackCardBase & {
  readonly kind: "offering";
  readonly package: string;
  readonly offering: string;
  readonly preview?: PackVisualPreview;
};

/** Product-neutral visual media display card referencing a Pack asset under `assets/`. */
export type PackVisualAssetCard = PackCardBase & {
  readonly kind: "asset";
  readonly asset: string;
  readonly assetKind: "video" | "image";
  readonly preview?: PackVisualPreview;
  readonly durationSeconds?: number;
};

/** Product-neutral audio media display card referencing a Pack asset under `assets/`. */
export type PackAudioAssetCard = PackCardBase & {
  readonly kind: "asset";
  readonly asset: string;
  readonly assetKind: "audio";
  readonly preview?: PackAudioPreview;
  readonly durationSeconds?: number;
};

export type PackAssetCard = PackVisualAssetCard | PackAudioAssetCard;
export type PackCard = PackOfferingCard | PackAssetCard;

export type PackDisplayCover = {
  readonly aspect?: string;
  readonly focus?: string;
  readonly poster?: string;
  readonly preview?: string;
};

export type PackDisplayVideo = {
  readonly id: string;
  readonly title?: PackLocalizedText;
  readonly src: string;
  readonly poster?: string;
  readonly aspect?: string;
};

/** Per-Pack public display layer (`display/packs/<packId>.json`, `hypit.pack-display.v1`). */
export type PackDisplay = {
  readonly format: typeof packDisplayFormat;
  readonly packId: string;
  readonly summary?: PackLocalizedText;
  readonly cover?: PackDisplayCover;
  readonly videos?: readonly PackDisplayVideo[];
  readonly cards: readonly PackCard[];
};

export function resolvePackText(
  value: PackLocalizedText | undefined,
  locale?: string,
): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  const requested = locale?.trim();
  if (requested) {
    const exact = value[requested];
    if (typeof exact === "string" && exact.length > 0) return exact;
    const base = requested.split(/[-_]/u)[0]?.toLowerCase();
    if (base) {
      for (const [key, text] of Object.entries(value)) {
        if (key.toLowerCase() === base || key.toLowerCase().startsWith(`${base}-`)) {
          if (typeof text === "string" && text.length > 0) return text;
        }
      }
    }
  }
  if (typeof value.en === "string" && value.en.length > 0) return value.en;
  const first = Object.values(value).find(entry => typeof entry === "string" && entry.length > 0);
  return first ?? "";
}

export function parsePackLocalizedText(raw: unknown, label: string): PackLocalizedText {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) throw new Error(`${label} must be non-empty.`);
    return trimmed;
  }
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be a string or localized text map.`);
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) throw new Error(`${label} must include at least one locale entry.`);
  const out: Record<string, string> = {};
  for (const [locale, text] of entries) {
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new Error(`${label}.${locale} must be a non-empty string.`);
    }
    out[locale.trim()] = text.trim();
  }
  return out;
}

export function parsePackVisualPreview(
  raw: unknown,
  baseUrl: string | undefined,
  label: string,
): PackVisualPreview | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error(`${label}.preview must be an object.`);
  }
  for (const key of Object.keys(raw)) {
    if (key !== "poster" && key !== "motion") {
      throw new Error(`${label}.preview only allows "poster" and "motion" (got "${key}").`);
    }
  }
  const poster = typeof raw.poster === "string" && raw.poster.trim().length > 0
    ? resolvePackUrl(raw.poster, baseUrl)
    : undefined;
  const motion = typeof raw.motion === "string" && raw.motion.trim().length > 0
    ? resolvePackUrl(raw.motion, baseUrl)
    : undefined;
  if (raw.poster !== undefined && poster === undefined) {
    throw new Error(`${label}.preview.poster must be a non-empty string.`);
  }
  if (raw.motion !== undefined && motion === undefined) {
    throw new Error(`${label}.preview.motion must be a non-empty string.`);
  }
  if (poster === undefined && motion === undefined) return undefined;
  return {
    ...(poster === undefined ? {} : { poster }),
    ...(motion === undefined ? {} : { motion }),
  };
}

export function parsePackAudioPreview(
  raw: unknown,
  baseUrl: string | undefined,
  label: string,
): PackAudioPreview | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error(`${label}.preview must be an object.`);
  }
  for (const key of Object.keys(raw)) {
    if (key !== "waveform" && key !== "audio") {
      throw new Error(`${label}.preview only allows "waveform" and "audio" on audio asset cards (got "${key}").`);
    }
  }
  let waveform: number[] | undefined;
  if (raw.waveform !== undefined) {
    if (!Array.isArray(raw.waveform) || raw.waveform.length === 0 || raw.waveform.length > maxPackWaveformSamples) {
      throw new Error(`${label}.preview.waveform must be an array of 1..${maxPackWaveformSamples} numbers in [0, 1].`);
    }
    waveform = [];
    for (let i = 0; i < raw.waveform.length; i += 1) {
      const sample = raw.waveform[i];
      if (typeof sample !== "number" || !Number.isFinite(sample) || sample < 0 || sample > 1) {
        throw new Error(`${label}.preview.waveform[${i}] must be a finite number in [0, 1].`);
      }
      waveform.push(sample);
    }
  }
  const audio = typeof raw.audio === "string" && raw.audio.trim().length > 0
    ? resolvePackUrl(raw.audio, baseUrl)
    : undefined;
  if (raw.audio !== undefined && audio === undefined) {
    throw new Error(`${label}.preview.audio must be a non-empty string.`);
  }
  if (waveform === undefined && audio === undefined) return undefined;
  return {
    ...(waveform === undefined ? {} : { waveform }),
    ...(audio === undefined ? {} : { audio }),
  };
}

const validCardAssetKinds = new Set<string>(packCardAssetKinds);
const allowedDisplayKeys = new Set(["format", "packId", "summary", "cover", "videos", "cards"]);
const allowedDisplayCoverKeys = new Set(["aspect", "focus", "poster", "preview"]);
const allowedDisplayVideoKeys = new Set(["id", "title", "src", "poster", "aspect"]);
const allowedPackOfferingCardKeys = new Set(["id", "packId", "title", "description", "kind", "package", "offering", "preview"]);
const allowedPackAssetCardKeys = new Set(["id", "packId", "title", "description", "kind", "asset", "assetKind", "durationSeconds", "preview"]);

export type ParsePackDisplayOptions = {
  readonly strict?: boolean;
  readonly expectedPackId?: string;
};

export function parsePackCard(
  raw: unknown,
  index: number,
  options: {
    readonly baseUrl?: string;
    readonly strict?: boolean;
    readonly defaultPackId?: string;
    readonly labelPrefix?: string;
  } = {},
): PackCard {
  const prefix = options.labelPrefix ?? "Pack card";
  const strict = options.strict === true;
  if (!isPlainObject(raw)) {
    throw new Error(`${prefix}[${index}] must be an object.`);
  }
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw new Error(`${prefix}[${index}] requires a non-empty id.`);
  }
  const id = raw.id.trim();
  const rawPackId = raw.packId === undefined ? options.defaultPackId : raw.packId;
  assertRemotePackId(rawPackId, `${prefix} "${id}".packId`);
  const packId = rawPackId;
  if (options.defaultPackId !== undefined && packId !== options.defaultPackId) {
    throw new Error(`${prefix} "${id}" packId "${packId}" must match display packId "${options.defaultPackId}".`);
  }
  const title = parsePackLocalizedText(raw.title, `${prefix} "${id}".title`);
  const description = raw.description === undefined
    ? undefined
    : parsePackLocalizedText(raw.description, `${prefix} "${id}".description`);

  const base = {
    id,
    packId,
    title,
    ...(description === undefined ? {} : { description }),
  };

  if (raw.kind === "asset") {
    if (strict) {
      for (const key of Object.keys(raw)) {
        if (!allowedPackAssetCardKeys.has(key)) {
          throw new Error(`${prefix} "${id}" has unexpected field "${key}".`);
        }
      }
    }
    const asset = normalizePackAssetRelPath(raw.asset, `${prefix} "${id}".asset`);
    const inferred = classifyProjectAssetFile(asset)?.kind;
    const rawKind = typeof raw.assetKind === "string" ? raw.assetKind : inferred;
    if (typeof rawKind !== "string" || !validCardAssetKinds.has(rawKind)) {
      throw new Error(`${prefix} "${id}" assetKind must be video, image, or audio (got "${String(rawKind)}").`);
    }
    const assetKind = rawKind as PackCardAssetKind;
    const duration = typeof raw.durationSeconds === "number" && Number.isFinite(raw.durationSeconds) && raw.durationSeconds >= 0
      ? { durationSeconds: raw.durationSeconds }
      : {};
    if (assetKind === "audio") {
      const preview = parsePackAudioPreview(raw.preview, options.baseUrl, `${prefix} "${id}"`);
      return {
        ...base,
        kind: "asset",
        asset,
        assetKind: "audio",
        ...(preview === undefined ? {} : { preview }),
        ...duration,
      };
    }
    const preview = parsePackVisualPreview(raw.preview, options.baseUrl, `${prefix} "${id}"`);
    return {
      ...base,
      kind: "asset",
      asset,
      assetKind,
      ...(preview === undefined ? {} : { preview }),
      ...duration,
    };
  }

  if (raw.kind !== "offering") {
    throw new Error(`${prefix} "${id}" has invalid kind "${String(raw.kind)}".`);
  }
  if (strict) {
    for (const key of Object.keys(raw)) {
      if (!allowedPackOfferingCardKeys.has(key)) {
        throw new Error(`${prefix} "${id}" has unexpected field "${key}".`);
      }
    }
  }
  if (typeof raw.package !== "string" || raw.package.trim().length === 0) {
    throw new Error(`${prefix} "${id}" requires a non-empty package.`);
  }
  const pkg = raw.package.trim();
  assertNpmPackageName(pkg, `${prefix} "${id}".package`);
  const parsedPkg = parsePackPackageName(pkg);
  if (parsedPkg === undefined || parsedPkg.packId !== packId) {
    throw new Error(`${prefix} "${id}" package "${pkg}" must belong to "@${packId}/*".`);
  }
  if (typeof raw.offering !== "string" || raw.offering.trim().length === 0) {
    throw new Error(`${prefix} "${id}" requires a non-empty offering.`);
  }
  const offering = raw.offering.trim();
  const preview = parsePackVisualPreview(raw.preview, options.baseUrl, `${prefix} "${id}"`);
  return {
    ...base,
    kind: "offering",
    package: pkg,
    offering,
    ...(preview === undefined ? {} : { preview }),
  };
}

function parseAspectString(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/u.test(raw.trim())) {
    throw new Error(`${label} must be "<w>:<h>".`);
  }
  return raw.trim();
}

/** Parse a per-Pack public display document (`display/packs/<packId>.json`, `hypit.pack-display.v1`). */
export function parsePackDisplay(
  raw: unknown,
  baseUrl?: string,
  options: ParsePackDisplayOptions = {},
): PackDisplay {
  const strict = options.strict === true;
  if (!isPlainObject(raw)) {
    throw new Error("Pack display document must be a JSON object.");
  }
  if (strict) {
    for (const key of Object.keys(raw)) {
      if (!allowedDisplayKeys.has(key)) {
        throw new Error(`Unexpected field "${key}" in Pack display document.`);
      }
    }
  }
  if (raw.format !== packDisplayFormat) {
    throw new Error(`Pack display document requires format "${packDisplayFormat}".`);
  }
  assertRemotePackId(raw.packId, "Pack display packId");
  const packId = raw.packId;
  if (options.expectedPackId !== undefined && packId !== options.expectedPackId) {
    throw new Error(`Pack display declares packId "${packId}", expected "${options.expectedPackId}".`);
  }
  const summary = raw.summary === undefined
    ? undefined
    : parsePackLocalizedText(raw.summary, `Pack display "${packId}".summary`);

  let cover: PackDisplayCover | undefined;
  if (raw.cover !== undefined) {
    if (!isPlainObject(raw.cover)) {
      throw new Error(`Pack display "${packId}".cover must be an object.`);
    }
    if (strict) {
      for (const key of Object.keys(raw.cover)) {
        if (!allowedDisplayCoverKeys.has(key)) {
          throw new Error(`Unexpected field "${key}" in Pack display "${packId}".cover.`);
        }
      }
    }
    const aspect = raw.cover.aspect === undefined
      ? undefined
      : parseAspectString(raw.cover.aspect, `Pack display "${packId}".cover.aspect`);
    const focus = typeof raw.cover.focus === "string" && raw.cover.focus.trim().length > 0
      ? raw.cover.focus.trim()
      : undefined;
    const poster = typeof raw.cover.poster === "string" && raw.cover.poster.trim().length > 0
      ? resolvePackUrl(raw.cover.poster, baseUrl)
      : undefined;
    const preview = typeof raw.cover.preview === "string" && raw.cover.preview.trim().length > 0
      ? resolvePackUrl(raw.cover.preview, baseUrl)
      : undefined;
    cover = {
      ...(aspect === undefined ? {} : { aspect }),
      ...(focus === undefined ? {} : { focus }),
      ...(poster === undefined ? {} : { poster }),
      ...(preview === undefined ? {} : { preview }),
    };
  }

  let videos: PackDisplayVideo[] | undefined;
  if (raw.videos !== undefined) {
    if (!Array.isArray(raw.videos)) {
      throw new Error(`Pack display "${packId}".videos must be an array.`);
    }
    videos = [];
    const seenVideoIds = new Set<string>();
    for (let i = 0; i < raw.videos.length; i += 1) {
      const entry = raw.videos[i];
      const vLabel = `Pack display "${packId}".videos[${i}]`;
      if (!isPlainObject(entry)) throw new Error(`${vLabel} must be an object.`);
      if (strict) {
        for (const key of Object.keys(entry)) {
          if (!allowedDisplayVideoKeys.has(key)) {
            throw new Error(`Unexpected field "${key}" in ${vLabel}.`);
          }
        }
      }
      if (typeof entry.id !== "string" || entry.id.trim().length === 0) {
        throw new Error(`${vLabel}.id must be a non-empty string.`);
      }
      const id = entry.id.trim();
      if (seenVideoIds.has(id)) {
        throw new Error(`Pack display "${packId}" repeats video id "${id}".`);
      }
      seenVideoIds.add(id);
      if (typeof entry.src !== "string" || entry.src.trim().length === 0) {
        throw new Error(`${vLabel}.src must be a non-empty string.`);
      }
      const src = resolvePackUrl(entry.src, baseUrl);
      const poster = typeof entry.poster === "string" && entry.poster.trim().length > 0
        ? resolvePackUrl(entry.poster, baseUrl)
        : undefined;
      const title = entry.title === undefined ? undefined : parsePackLocalizedText(entry.title, `${vLabel}.title`);
      const aspect = entry.aspect === undefined ? undefined : parseAspectString(entry.aspect, `${vLabel}.aspect`);
      videos.push({
        id,
        src,
        ...(title === undefined ? {} : { title }),
        ...(poster === undefined ? {} : { poster }),
        ...(aspect === undefined ? {} : { aspect }),
      });
    }
  }

  if (!Array.isArray(raw.cards)) {
    throw new Error(`Pack display "${packId}" requires a cards array.`);
  }
  const cards: PackCard[] = [];
  const seenCardIds = new Set<string>();
  for (let i = 0; i < raw.cards.length; i += 1) {
    const card = parsePackCard(raw.cards[i], i, {
      ...(baseUrl === undefined ? {} : { baseUrl }),
      strict,
      defaultPackId: packId,
      labelPrefix: `Pack display "${packId}" card`,
    });
    if (seenCardIds.has(card.id)) {
      throw new Error(`Pack display "${packId}" repeats card id "${card.id}".`);
    }
    seenCardIds.add(card.id);
    cards.push(card);
  }

  return {
    format: packDisplayFormat,
    packId,
    ...(summary === undefined ? {} : { summary }),
    ...(cover === undefined ? {} : { cover }),
    ...(videos === undefined ? {} : { videos }),
    cards,
  };
}
