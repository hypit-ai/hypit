import { HypitError, type LocalizedText } from "@hypit/project";

export const packManifestFormat = "hypit.pack.v1" as const;
export const packsIndexFormat = "hypit.packs-index.v1" as const;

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

export const packEntitlements = ["login", "claim", "pro", "restricted"] as const;
export type PackEntitlement = typeof packEntitlements[number];

export type PackAuthor = {
  readonly name: string;
  readonly handle?: string;
  readonly url?: string;
};

/** Pure identity and engine compatibility manifest (`pack.json`, 6 fields, no Pack-level SemVer). */
export type PackManifest = {
  readonly format: typeof packManifestFormat;
  readonly id: string;
  readonly title: LocalizedText;
  readonly description?: LocalizedText;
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

export type RemotePackIndexEntry = {
  readonly id: string;
  readonly title: LocalizedText;
  readonly description?: LocalizedText;
  readonly author?: PackAuthor;
  readonly entitlement: PackEntitlement;
  readonly bytes: number;
  readonly minEngineVersion?: string;
  readonly publishedAt?: string;
  readonly slots?: Partial<PackSlotsSummary>;
};

export type PacksRemoteIndex = {
  readonly format: typeof packsIndexFormat;
  readonly updatedAt?: string;
  readonly packs: readonly RemotePackIndexEntry[];
};

export type ProjectedPack = {
  readonly id: string;
  readonly title: LocalizedText;
  readonly description?: LocalizedText;
  readonly author?: PackAuthor;
  readonly minEngineVersion?: string;
  readonly incompatible?: boolean;
  readonly entitlement: PackEntitlement;
  readonly bytes: number;
  readonly publishedAt?: string;
  readonly slots: PackSlotsSummary;
};

export type PacksProjection = {
  readonly updatedAt?: string;
  readonly packs: readonly ProjectedPack[];
};

export type DownloadPackInput = {
  readonly packId: string;
  /** Destination directory; must not exist yet or must be empty. */
  readonly destinationDir: string;
  readonly claimCode?: string;
  readonly signal?: AbortSignal;
};

export type DownloadPackResult = {
  readonly packId: string;
  readonly directory: string;
  readonly bytes: number;
  readonly hasTimeline: boolean;
  readonly hasCanvas: boolean;
};

/**
 * Remote `packs/v1` catalog syncer + Pack downloader.
 * A downloaded Pack is an ordinary directory.
 */
export interface ApplicationPacksService {
  observe(options?: { readonly refresh?: boolean; readonly query?: string }): Promise<PacksProjection>;
  inspect(packId: string, options?: { readonly refresh?: boolean }): Promise<ProjectedPack>;
  /** Download, verify and extract a Pack archive as-is into an empty destination directory. */
  download(input: DownloadPackInput): Promise<DownloadPackResult>;
  close?(): void | Promise<void>;
}
