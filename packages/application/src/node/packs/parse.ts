import { parseLocalizedText } from "@hypit/project";
import { assertRemotePackId, packManifestFormat, type PackAuthor, type PackManifest } from "../../packs.js";

const allowedManifestKeys = new Set([
  "format",
  "id",
  "title",
  "summary",
  "description",
  "author",
  "prompt",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseAuthor(raw: unknown, label: string): PackAuthor {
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
 * Parse a `pack.json` manifest (`hypit.pack.v1`): the single metadata document inside a Pack.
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
  const title = parseLocalizedText(raw.title, `Pack "${id}".title`);
  const summary = raw.summary === undefined ? undefined : parseLocalizedText(raw.summary, `Pack "${id}".summary`);
  const description = raw.description === undefined
    ? undefined
    : parseLocalizedText(raw.description, `Pack "${id}".description`);
  const author = parseAuthor(raw.author, `Pack "${id}".author`);
  const prompt = raw.prompt === undefined ? undefined : parseLocalizedText(raw.prompt, `Pack "${id}".prompt`);

  return {
    format: packManifestFormat,
    id,
    title,
    ...(summary === undefined ? {} : { summary }),
    ...(description === undefined ? {} : { description }),
    author,
    ...(prompt === undefined ? {} : { prompt }),
  };
}
