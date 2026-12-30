import {
  assertRemotePackId,
  packManifestFormat,
  parsePackLocalizedText,
  type PackAuthor,
  type PackManifest,
} from "@hypit/project";

const allowedManifestKeys = new Set([
  "format",
  "id",
  "title",
  "description",
  "author",
  "minEngineVersion",
]);

function parseSemver(version: string): readonly [number, number, number, string | undefined] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(version.trim());
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4]];
}

function compareEngineSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa === undefined || pb === undefined) return 0;
  if (pa[0] !== pb[0]) return pa[0] - pb[0];
  if (pa[1] !== pb[1]) return pa[1] - pb[1];
  if (pa[2] !== pb[2]) return pa[2] - pb[2];
  if (pa[3] === pb[3]) return 0;
  if (pa[3] === undefined) return 1;
  if (pb[3] === undefined) return -1;
  return pa[3] < pb[3] ? -1 : 1;
}

/** Whether a text is a version that `isEngineVersionSatisfied` can compare. */
export function isEngineVersion(version: string): boolean {
  return parseSemver(version) !== undefined;
}

/** Returns true when running Hypit engine `current` satisfies `>= minimum` (or when either is absent/unparseable). */
export function isEngineVersionSatisfied(current: string | undefined, minimum: string | undefined): boolean {
  if (current === undefined || minimum === undefined) return true;
  return compareEngineSemver(current, minimum) >= 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseAuthor(raw: unknown, label: string): PackAuthor | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw) || typeof raw.name !== "string" || raw.name.trim().length === 0) {
    throw new Error(`${label} must be an object with a non-empty name.`);
  }
  return {
    name: raw.name.trim(),
    ...(typeof raw.handle === "string" && raw.handle.trim().length > 0 ? { handle: raw.handle.trim() } : {}),
    ...(typeof raw.url === "string" && raw.url.trim().length > 0 ? { url: raw.url.trim() } : {}),
  };
}

/**
 * Parse a 6-field identity `pack.json` manifest (`hypit.pack.v1`, no Pack-level SemVer).
 */
export function parsePackManifest(raw: unknown): PackManifest {
  if (!isPlainObject(raw)) {
    throw new Error("Pack manifest must be a JSON object.");
  }
  for (const key of Object.keys(raw)) {
    if (!allowedManifestKeys.has(key)) {
      throw new Error(`Unknown Pack manifest field "${key}".`);
    }
  }
  if (raw.format !== packManifestFormat) {
    throw new Error(`Pack manifest requires format "${packManifestFormat}".`);
  }
  assertRemotePackId(raw.id, "Pack manifest id");
  const id = raw.id;
  const title = parsePackLocalizedText(raw.title, `Pack "${id}".title`);
  const description = raw.description === undefined
    ? undefined
    : parsePackLocalizedText(raw.description, `Pack "${id}".description`);
  const author = parseAuthor(raw.author, `Pack "${id}".author`);
  const minEngineVersion = typeof raw.minEngineVersion === "string" && raw.minEngineVersion.trim().length > 0
    ? raw.minEngineVersion.trim()
    : undefined;

  return {
    format: packManifestFormat,
    id,
    title,
    ...(description === undefined ? {} : { description }),
    ...(author === undefined ? {} : { author }),
    ...(minEngineVersion === undefined ? {} : { minEngineVersion }),
  };
}
