import { HypitError, type LocalizedText } from "@hypit/project";

export const packManifestFile = "pack.json";
export const packSkillFile = "SKILL.md";
export const packManifestFormat = "hypit.pack.v1" as const;

export const maxPackIdLength = 64 as const;

/** Platform and route namespaces that a published Pack cannot register. */
export const reservedPackNamespaces: ReadonlySet<string> = new Set([
  "official",
  "system",
  "admin",
  "api",
  "cdn",
  "app",
  "studio",
  "packs",
  "discover",
  "models",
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

function assertPackValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new HypitError("invalid-request", "invalid-pack-id", message);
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

/**
 * Which subscription may download a Pack. `pro` also admits Ultra, `invite` admits no subscription. A redeemed code
 * or an invitation admits an account to any of them.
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

export type PackAuthor = {
  readonly name: string;
  readonly handle?: string;
  readonly url?: string;
};

/** Single metadata document of a Pack (`pack.json`, `hypit.pack.v1`). HypiHub assigns release version numbers. */
export type PackManifest = {
  readonly format: typeof packManifestFormat;
  readonly id: string;
  readonly title: LocalizedText;
  readonly summary?: LocalizedText;
  readonly description?: LocalizedText;
  readonly author: PackAuthor;
  readonly prompt?: LocalizedText;
};

/** A Pack of the community as the signed-in account sees it. */
export type ProjectedPack = {
  readonly id: string;
  readonly title: LocalizedText;
  readonly description?: LocalizedText;
  readonly author: PackAuthor;
  readonly access: PackAccess;
  readonly category: PackCategory;
  readonly tags: readonly string[];
  readonly version: number;
  readonly bytes: number;
  readonly approvedAt: string;
  readonly hasTimeline: boolean;
  readonly hasComponents: boolean;
  readonly hasSkill: boolean;
};

/** Conditions for the list, the parameters of `GET /v1/community/packs`. */
export type CommunityPackQuery = {
  readonly q?: string;
  readonly author?: string;
  readonly category?: string;
  readonly tag?: string;
  readonly access?: string;
  readonly sort?: string;
  readonly cursor?: string;
  readonly limit?: number;
};

export type PacksProjection = {
  readonly packs: readonly ProjectedPack[];
  readonly nextCursor: string | null;
  /** Public Packs that match. */
  readonly total: number;
};

/** Each transfer has its own job, even when multiple projects start from the same Pack. */
export const packJobPrefix = { download: "pack.download:", submit: "pack.submit:" } as const;

export type DownloadPackInput = {
  readonly packId: string;
  /** Optional per-request UUID for a caller observing this download's progress. */
  readonly downloadId?: string;
  /** Destination directory; must not exist yet or must be empty. */
  readonly destinationDir: string;
  readonly signal?: AbortSignal;
};

export type DownloadPackResult = {
  readonly packId: string;
  readonly directory: string;
  readonly skillPath?: string;
  readonly bytes: number;
  readonly hasTimeline: boolean;
  readonly hasCanvas: boolean;
};

/** The Packs of the community. A downloaded Pack is an ordinary directory. */
export interface ApplicationPacksService {
  observe(query?: CommunityPackQuery): Promise<PacksProjection>;
  /** Download and verify a Pack and write its contents into an empty destination directory. */
  download(input: DownloadPackInput): Promise<DownloadPackResult>;
}
