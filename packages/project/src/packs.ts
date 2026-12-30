import { classifyProjectAssetFile } from "@hypit/media";
import { HypitError } from "./errors.js";
import { isValidLocaleTag } from "./localization.js";
import { assertNpmPackageName } from "./manifest.js";

export const packManifestFormat = "hypit.pack.v1" as const;
export const packDisplayFormat = "hypit.pack-display.v1" as const;
export const packCommunityFormat = "hypit.community.v1" as const;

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

/**
 * Which subscription may install a Pack. `pro` also admits Ultra, `invite` admits no subscription. A redeemed
 * code or an invitation admits an account to any of them.
 */
export const packAccessLevels = ["free", "pro", "ultra", "invite"] as const;
export type PackAccess = typeof packAccessLevels[number];

/** The fixed categories of the community, in the order its Explore page shows them. */
export const packCategories = [
  "creator-styles",
  "launch-video",
  "faceless",
  "fan-edits",
  "talking-head-ugc",
  "effects-motion",
  "audio-sfx",
  "components",
] as const;
export type PackCategory = typeof packCategories[number];

export const maxPackTags = 5 as const;
/** A tag ID. Its names in each language are kept by the community. */
export const packTagPattern = /^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/u;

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
  readonly hasTimeline: boolean;
  /** The community tells only the three above. The others are known once the Pack is installed. */
  readonly hasAssets?: boolean;
  readonly hasCanvas?: boolean;
  readonly hasScripts?: boolean;
  readonly componentCount?: number;
  readonly assetCount?: number;
};

/** Direct audiovisual asset kinds permitted on public display / curation asset cards. */
export const packCardAssetKinds = ["video", "image", "audio"] as const;
export type PackCardAssetKind = typeof packCardAssetKinds[number];

/** Public visual preview for image/video asset cards and Offering cards. */
export type PackVisualPreview = {
  readonly poster?: string;
  readonly motion?: string;
};

/** Public preview for audio asset cards: an audition clip. */
export type PackAudioPreview = {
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
};

/** Product-neutral audio media display card referencing a Pack asset under `assets/`. */
export type PackAudioAssetCard = PackCardBase & {
  readonly kind: "asset";
  readonly asset: string;
  readonly assetKind: "audio";
  readonly preview?: PackAudioPreview;
};

export type PackAssetCard = PackVisualAssetCard | PackAudioAssetCard;
export type PackCard = PackOfferingCard | PackAssetCard;

/** The tabs of the editor's left panel. An image or video asset card is `asset`, an audio one `audio`. */
const packCardCategories = ["asset", "audio", "text", "component", "effect", "transition"] as const;
export type PackCardCategory = typeof packCardCategories[number];

/** Categories an Offering can have, decided by the kind of Offering. */
export type PackOfferingCategory = Exclude<PackCardCategory, "asset">;

/**
 * Facts about one card that are extracted from the Pack's files instead of written by its author.
 * A Pack stores them in `contents.json` as `cards[<card id>]`, beside its `display.json`.
 */
export type PackCardContents = {
  /** Required for an Offering card. An asset card's category follows from its `assetKind`. */
  readonly category?: PackCardCategory;
  readonly durationSeconds?: number;
  /** Normalized [0, 1] peak samples of an audio asset. */
  readonly waveform?: readonly number[];
};

/** Facts about the project inside a Pack. The timeline facts are `null` without a timeline, the node count without a canvas. */
export type PackProjectFacts = {
  readonly width: number | null;
  readonly height: number | null;
  readonly durationSeconds: number | null;
  readonly trackCount: number | null;
  readonly canvasNodeCount: number | null;
};

/** What a Pack contains, extracted from its files when it was submitted (`contents.json` of an installed Pack). */
export type PackContentsFacts = {
  readonly hasTimeline: boolean;
  readonly hasComponents: boolean;
  readonly hasSkill: boolean;
  /** Whether it has files for Agents under `agents/` or `references/`. */
  readonly hasAgentFiles: boolean;
  readonly project: PackProjectFacts | null;
  readonly cards: Readonly<Record<string, PackCardContents>>;
};

/** One rule a submission directory breaks. `path` locates it in the file, for example `cards[0].preview.poster`. */
export type PackProblem = {
  readonly file: string;
  readonly path: string;
  readonly message: string;
};

/** What only the community shows (`community.json`, `hypit.community.v1`). */
export type PackCommunity = {
  readonly format: typeof packCommunityFormat;
  readonly category: PackCategory;
  /** Put into the prompt box when someone chooses to use the Pack. */
  readonly prompt: PackLocalizedText;
  readonly tags: readonly string[];
};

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

/** Per-Pack public display layer (`display.json`, `hypit.pack-display.v1`). */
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
    if (key !== "audio") {
      throw new Error(`${label}.preview only allows "audio" on audio asset cards (got "${key}").`);
    }
  }
  const audio = typeof raw.audio === "string" && raw.audio.trim().length > 0
    ? resolvePackUrl(raw.audio, baseUrl)
    : undefined;
  if (raw.audio !== undefined && audio === undefined) {
    throw new Error(`${label}.preview.audio must be a non-empty string.`);
  }
  return audio === undefined ? undefined : { audio };
}

const validCardAssetKinds = new Set<string>(packCardAssetKinds);
const allowedDisplayKeys = new Set(["format", "packId", "summary", "cover", "videos", "cards"]);
const allowedDisplayCoverKeys = new Set(["aspect", "focus", "poster", "preview"]);
const allowedDisplayVideoKeys = new Set(["id", "title", "src", "poster", "aspect"]);
const allowedPackOfferingCardKeys = new Set(["id", "packId", "title", "description", "kind", "package", "offering", "preview"]);
const allowedPackAssetCardKeys = new Set(["id", "packId", "title", "description", "kind", "asset", "assetKind", "preview"]);
/** Card fields that come from the Pack's files. Writing them by hand is refused. */
export const extractedPackCardFields = ["category", "durationSeconds", "waveform"] as const;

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

  if (strict) {
    for (const key of extractedPackCardFields) {
      if (Object.hasOwn(raw, key)) throw new Error(`${prefix} "${id}" must not contain "${key}", which is extracted from the files of the Pack.`);
    }
  }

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
    if (assetKind === "audio") {
      const preview = parsePackAudioPreview(raw.preview, options.baseUrl, `${prefix} "${id}"`);
      return {
        ...base,
        kind: "asset",
        asset,
        assetKind: "audio",
        ...(preview === undefined ? {} : { preview }),
      };
    }
    const preview = parsePackVisualPreview(raw.preview, options.baseUrl, `${prefix} "${id}"`);
    return {
      ...base,
      kind: "asset",
      asset,
      assetKind,
      ...(preview === undefined ? {} : { preview }),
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

const validCardCategories = new Set<string>(packCardCategories);

export function parsePackCardContents(raw: unknown, label: string): PackCardContents {
  if (!isPlainObject(raw)) throw new Error(`${label} must be an object.`);
  const { category, durationSeconds, waveform } = raw;
  if (category !== undefined && (typeof category !== "string" || !validCardCategories.has(category))) {
    throw new Error(`${label}.category "${String(category)}" is unknown.`);
  }
  if (durationSeconds !== undefined
    && (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds < 0)) {
    throw new Error(`${label}.durationSeconds must be a non-negative number.`);
  }
  if (waveform !== undefined && (!Array.isArray(waveform) || waveform.length === 0 || waveform.length > maxPackWaveformSamples
    || waveform.some(sample => typeof sample !== "number" || !(sample >= 0 && sample <= 1)))) {
    throw new Error(`${label}.waveform must be 1 to ${maxPackWaveformSamples} numbers in [0, 1].`);
  }
  return {
    ...(category === undefined ? {} : { category: category as PackCardCategory }),
    ...(durationSeconds === undefined ? {} : { durationSeconds }),
    ...(waveform === undefined ? {} : { waveform: waveform as readonly number[] }),
  };
}

function parseAspectString(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/u.test(raw.trim())) {
    throw new Error(`${label} must be "<w>:<h>".`);
  }
  return raw.trim();
}

/** Parse a per-Pack public display document (`display.json`, `hypit.pack-display.v1`). */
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

/** One rule a document breaks. `path` locates the field, for example `cards[0].title`. */
export type PackFieldProblem = { readonly path: string; readonly message: string };

/** Whether a text shows anything. Spaces and control characters do not. */
export function isPackTextFilled(value: unknown): value is string {
  return typeof value === "string" && /[^\s\p{Cc}]/u.test(value);
}

/** What is wrong with a text that is shown in one or more languages. */
export function checkPackText(raw: unknown, path: string): readonly PackFieldProblem[] {
  if (raw === undefined || raw === null || raw === "") return [{ path, message: "This text is missing." }];
  if (typeof raw === "string") return isPackTextFilled(raw) ? [] : [{ path, message: "This text is empty." }];
  if (!isPlainObject(raw)) return [{ path, message: 'Write a text for at least one language, such as { "en": "..." }.' }];
  const entries = Object.entries(raw);
  if (entries.length === 0) return [{ path, message: "Write this text in at least one language." }];
  return entries.flatMap(([locale, text]) => [
    ...(isValidLocaleTag(locale) ? [] : [{ path: `${path}.${locale}`, message: `"${locale}" is not a language tag such as en or zh-CN.` }]),
    ...(isPackTextFilled(text) ? [] : [{ path: `${path}.${locale}`, message: "This text is empty." }]),
  ]);
}

const communityFields = new Set(["format", "category", "prompt", "tags"]);

/** Every rule a community document (`community.json`, `hypit.community.v1`) breaks. */
export function checkPackCommunity(raw: unknown): readonly PackFieldProblem[] {
  if (!isPlainObject(raw)) return [{ path: "", message: "The document must be a JSON object." }];
  const { format, category, prompt, tags } = raw;
  const problems: PackFieldProblem[] = Object.keys(raw)
    .filter(field => !communityFields.has(field))
    .map(field => ({ path: field, message: "This field is unknown." }));
  if (format !== packCommunityFormat) problems.push({ path: "format", message: `The format must be "${packCommunityFormat}".` });
  if (!(packCategories as readonly unknown[]).includes(category)) {
    problems.push({ path: "category", message: `Choose one of ${packCategories.join(", ")}.` });
  }
  problems.push(...checkPackText(prompt, "prompt"));
  if (tags === undefined) return problems;
  if (!Array.isArray(tags)) return [...problems, { path: "tags", message: "Tags must be a list of tag IDs." }];
  if (tags.length > maxPackTags) problems.push({ path: "tags", message: `At most ${maxPackTags} tags are allowed.` });
  tags.forEach((tag, index) => {
    if (typeof tag !== "string" || !packTagPattern.test(tag)) problems.push({ path: `tags[${index}]`, message: "This is not a tag ID." });
    else if (tags.indexOf(tag) !== index) problems.push({ path: `tags[${index}]`, message: `The tag "${tag}" is repeated.` });
  });
  return problems;
}

export function parsePackCommunity(raw: unknown): PackCommunity {
  const [problem] = checkPackCommunity(raw);
  if (problem !== undefined) throw new Error(`community.json ${problem.path}: ${problem.message}`);
  return { tags: [], ...raw as Omit<PackCommunity, "tags"> & { readonly tags?: readonly string[] } };
}
