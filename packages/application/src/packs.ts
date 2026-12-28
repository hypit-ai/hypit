import { HypitError, type ProjectHost } from "@hypit/project";

export const packManifestFormat = "hypit.pack.v1" as const;
export const packsIndexFormat = "hypit.packs-index.v1" as const;

/** Official pre-installed core Pack ID (an ordinary `hypit.<slug>` Pack seeded on startup). */
export const corePackId = "hypit.core" as const;

export const maxPackIdLength = 64 as const;

/** Platform / route / local-only namespaces forbidden from remote Pack registration. */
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
  "link",
  "unlink",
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

export function isLocalOnlyPackId(value: string): boolean {
  const parsed = parsePackId(value);
  return parsed !== undefined && parsed.namespace === "my";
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
    `${label} "${value}" uses a reserved or local-only namespace.`,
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

/** Pure identity Pack manifest (`pack.json`), shared by local sources and installed Packs. */
export type PackManifest = {
  readonly format: typeof packManifestFormat;
  readonly id: string;
  readonly version: string;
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

export type RemotePackIndexEntry = {
  readonly id: string;
  readonly version: string;
  readonly title: PackLocalizedText;
  readonly description?: PackLocalizedText;
  readonly author?: PackAuthor;
  readonly entitlement: PackEntitlement;
  readonly bytes: number;
  readonly minEngineVersion?: string;
  readonly slots?: Partial<PackSlotsSummary>;
  /** Optional direct `.zip` archive URL (used for local `file://` / test servers or public mirrors; protected paths go through content grant). */
  readonly archiveUrl?: string;
};

export type PacksRemoteIndex = {
  readonly format: typeof packsIndexFormat;
  readonly updatedAt?: string;
  readonly packs: readonly RemotePackIndexEntry[];
};

export type PackLocalComponent = {
  readonly slug: string;
  readonly package: string;
  readonly path: string;
  readonly kind: "file" | "directory";
};

export type PackLocalAsset = {
  readonly relPath: string;
  readonly name: string;
  readonly kind: PackAssetKind;
  readonly mediaType: string;
  readonly bytes: number;
};

export type ProjectedPack = {
  readonly id: string;
  readonly version: string;
  readonly title: PackLocalizedText;
  readonly description?: PackLocalizedText;
  readonly author?: PackAuthor;
  readonly minEngineVersion?: string;
  readonly incompatible?: boolean;
  readonly entitlement?: PackEntitlement;
  readonly bytes?: number;
  readonly pinned: boolean;
  /** Disk truth: `"ready"` when `<dataRoot>/packs/<id>/pack.json` exists, else `"available"`. */
  readonly state: "available" | "ready";
  /** True when mounted via symlink/junction (`hypit pack link`). */
  readonly linked?: boolean;
  /** True when the remote catalog publishes a newer version than the locally installed `pack.json`. */
  readonly updateAvailable?: boolean;
  readonly remoteVersion?: string;
  /** Absolute directory on disk when `state === "ready"`. */
  readonly directory?: string;
  readonly slots: PackSlotsSummary;
  readonly components?: readonly PackLocalComponent[];
  readonly assets?: readonly PackLocalAsset[];
};

export type PacksProjection = {
  readonly source: "local" | "cache" | "remote";
  readonly revision?: string;
  readonly updatedAt?: string;
  readonly packs: readonly ProjectedPack[];
};

export type ApplicationPacksChangeEvent = {
  readonly packId?: string;
  readonly catalogUpdated?: boolean;
};

export type ApplicationPacksChangeListener = (event: ApplicationPacksChangeEvent) => void;

export type InstallPackOptions = {
  readonly update?: boolean;
  readonly force?: boolean;
  readonly claimCode?: string;
  readonly signal?: AbortSignal;
};

export type InstallPackResult = {
  readonly packId: string;
  readonly version: string;
  readonly directory: string;
  readonly downloaded: boolean;
  readonly updated: boolean;
  readonly bytes?: number;
};

export type RemovePackResult = {
  readonly packId: string;
  readonly removed: boolean;
  readonly unlinked: boolean;
};

export type LinkPackResult = {
  readonly packId: string;
  readonly version: string;
  readonly directory: string;
  readonly target: string;
};

/** Precondition error raised by pure-local adoption or project creation when required Pack(s) are not installed. */
export class PackNotInstalledError extends HypitError {
  readonly missingPackIds: readonly string[];

  constructor(missingPackIds: readonly string[]) {
    const ids = [...new Set(missingPackIds)].sort();
    super(
      "precondition",
      "pack-not-installed",
      `Required Pack(s) not installed locally: ${ids.join(", ")}. Install them first via pack.install.`,
      { subject: { missingPackIds: ids.join(",") } },
    );
    this.missingPackIds = ids;
  }
}

export type PackAdoptItem =
  | { readonly kind: "component"; readonly packId: string; readonly slug: string }
  | { readonly kind: "asset"; readonly packId: string; readonly path: string };

export type AdoptPackItemsInput = {
  readonly project: ProjectHost;
  readonly items: readonly PackAdoptItem[];
  readonly overwrite?: boolean;
};

export type AdoptedPackComponentEntry = {
  readonly kind: "component";
  readonly packId: string;
  readonly slug: string;
  readonly package: string;
  readonly adoptedPath: string;
  readonly reused: boolean;
};

export type AdoptedPackAssetEntry = {
  readonly kind: "asset";
  readonly packId: string;
  readonly relPath: string;
  readonly adoptedPath: string;
  readonly mediaType: string;
  readonly reused: boolean;
  /** Package name that declared this asset as a `defaultAsset` companion when auto-adopted. */
  readonly companionOf?: string;
};

export type AdoptPackItemsResult = {
  readonly components: readonly AdoptedPackComponentEntry[];
  readonly assets: readonly AdoptedPackAssetEntry[];
};

export type NewProjectFromPackInput = {
  readonly packId: string;
  readonly destinationDir: string;
  readonly name?: string;
  readonly overwrite?: boolean;
};

export type NewProjectFromPackResult = {
  readonly packId: string;
  readonly version: string;
  readonly projectRoot: string;
  readonly name: string;
  readonly hasTimeline: boolean;
  readonly hasCanvas: boolean;
  readonly copiedComponents: readonly string[];
  readonly skillPath?: string;
};

export type ResolvedPackLocalAsset = {
  readonly packId: string;
  readonly relPath: string;
  readonly absPath: string;
  readonly mediaType: string;
  readonly bytes: number;
};

/**
 * Unified local Pack store + remote `packs/v1` catalog syncer + pure-local idempotent batch project adopter.
 * `<HYPIT_DATA_ROOT>/packs/<packId>/` is the sole local truth (including the pre-seeded `hypit.core` Pack).
 */
export interface ApplicationPacksService {
  observe(options?: { readonly refresh?: boolean }): Promise<PacksProjection>;
  inspect(packId: string, options?: { readonly refresh?: boolean }): Promise<ProjectedPack>;
  install(packId: string, options?: InstallPackOptions): Promise<InstallPackResult>;
  remove(packId: string): Promise<RemovePackResult>;
  link(sourceDir: string): Promise<LinkPackResult>;
  unlink(packId: string): Promise<RemovePackResult>;
  /** Pure-local idempotent batch adoption into a project; throws `PackNotInstalledError` if any Pack is missing. */
  adopt(input: AdoptPackItemsInput): Promise<AdoptPackItemsResult>;
  /** Pure-local project creation from an installed Pack; throws `PackNotInstalledError` if target or external Packs are missing. */
  newProjectFromPack(input: NewProjectFromPackInput): Promise<NewProjectFromPackResult>;
  resolveLocalAsset(packId: string, relPath: string): Promise<ResolvedPackLocalAsset | undefined>;
  subscribe(listener: ApplicationPacksChangeListener): () => void;
  close?(): void | Promise<void>;
}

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
