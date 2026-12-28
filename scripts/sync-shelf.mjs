import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cdnPointerFormat,
  requireSha256,
  sha256Hex,
  validateCdnPointer,
  validateShelfCrossReferences,
} from "./dist/hypit-content-validators.mjs";

const rootDirectory = fileURLToPath(new URL("../", import.meta.url));
const defaultShelfUrl = "https://cdn.hypit.ai/shelf/v1/latest.json";
const defaultShelfOutFile = join(rootDirectory, "packages", "nle", "shelf", "default.json");

function usage() {
  return [
    "Sync the bundled official NLE shelf snapshot from the official CDN.",
    "",
    "Usage:",
    "  node scripts/sync-shelf.mjs [--url <latest.json-url>] [--revision <sha256>] [--out <file>]",
  ].join("\n");
}

function parseArgs(argv) {
  let url = process.env.HYPIT_SHELF_CATALOG_URL?.trim() || defaultShelfUrl;
  let revision;
  let out = defaultShelfOutFile;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    }
    const next = argv[i + 1];
    if (arg === "--url") {
      if (!next) throw new Error("--url requires a value.");
      url = next;
      i += 1;
    } else if (arg === "--revision") {
      if (!next) throw new Error("--revision requires a 64-character SHA-256.");
      revision = requireSha256(next, "--revision");
      i += 1;
    } else if (arg === "--out") {
      if (!next) throw new Error("--out requires a file path.");
      out = resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const normalizedUrl = url.endsWith(".json")
    ? url
    : url.replace(/\/+$/u, "").endsWith("/shelf/v1")
      ? `${url.replace(/\/+$/u, "")}/latest.json`
      : `${url.replace(/\/+$/u, "")}/shelf/v1/latest.json`;
  return { url: normalizedUrl, revision, out };
}

async function fetchBuffer(target) {
  const response = await fetch(target, { headers: { accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText} fetching ${target}.`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function atomicWrite(filePath, content) {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(dirname(filePath), { recursive: true });
  try {
    await writeFile(tempPath, content);
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

const { url, revision, out } = parseArgs(process.argv.slice(2));

let pointer;
if (revision === undefined) {
  const pointerBytes = await fetchBuffer(url);
  pointer = validateCdnPointer(JSON.parse(pointerBytes.toString("utf8")), "shelf/v1");
} else {
  pointer = validateCdnPointer({
    format: cdnPointerFormat,
    channel: "shelf/v1",
    revision,
    snapshot: `snapshots/${revision}.json`,
    publishedAt: new Date().toISOString(),
  }, "shelf/v1");
}

const snapshotUrl = new URL(pointer.snapshot, url).href;
const snapshotBytes = await fetchBuffer(snapshotUrl);
const actualRevision = sha256Hex(snapshotBytes);
if (actualRevision !== pointer.revision) {
  throw new Error(`Snapshot SHA-256 mismatch for ${snapshotUrl}: expected ${pointer.revision}, got ${actualRevision}.`);
}

const parsed = JSON.parse(snapshotBytes.toString("utf8"));
const validated = validateShelfCrossReferences(parsed, {
  baseUrl: snapshotUrl,
  requirePublicBlobPaths: true,
});
const bundledUpdatedAt = validated.updatedAt ?? pointer.publishedAt;
const bundledBytes = validated.updatedAt !== undefined
  ? snapshotBytes
  : Buffer.from(JSON.stringify({
      format: parsed.format,
      updatedAt: bundledUpdatedAt,
      subcategories: parsed.subcategories,
      cards: parsed.cards,
    }, null, 2) + "\n", "utf8");
validateShelfCrossReferences(JSON.parse(bundledBytes.toString("utf8")), {
  baseUrl: snapshotUrl,
  requirePublicBlobPaths: true,
});

await atomicWrite(out, bundledBytes);

console.log(
  `Synced shelf/v1 ${pointer.revision} (${validated.cards.length} cards, ${Object.keys(validated.subcategories).length} categories, updatedAt=${bundledUpdatedAt}, ${bundledBytes.byteLength} bytes) -> ${out}`,
);
