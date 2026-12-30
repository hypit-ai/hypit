import { existsSync, realpathSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { classifyProjectAssetFile } from "@hypit/media";
import {
  isValidPackComponentSlug,
  isValidRemotePackId,
  normalizePackAssetRelPath,
  packComponentPackageName,
  parsePackCardContents,
  parsePackCommunity,
  parsePackDisplay,
  projectCanvasFile,
  projectTimelineFile,
  type PackCommunity,
  type PackManifest,
  type PackSlotsSummary,
} from "@hypit/project";
import type {
  InstalledPackCard,
  PackLocalAsset,
  PackLocalComponent,
} from "../../packs.js";
import { resolvePackComponentEntry } from "./pack-component.js";
import { parsePackManifest } from "./parse.js";

const codeExtensions = new Set([".tsx", ".ts", ".mjs", ".js"]);

/** Written into a Pack by its installation, beside the files that came with it. */
export const packInstallRecordFile = ".install.json";

export type PackInstallRecord = {
  /** First installation. Updating a Pack keeps it, so the Pack keeps its place in the editor. */
  readonly installedAt: string;
  /** Version of the community that was installed. */
  readonly version: number;
};

export type LocalInstalledPack = {
  readonly id: string;
  readonly directory: string;
  readonly manifest: PackManifest;
  readonly slots: PackSlotsSummary;
  readonly components: readonly PackLocalComponent[];
  readonly assets: readonly PackLocalAsset[];
  readonly cards: readonly InstalledPackCard[];
  /** Absent for a Pack that was never in the community, for example a bundled one. */
  readonly community?: PackCommunity;
  /** Derived from the time `pack.json` was written, which every seed, install and update does. */
  readonly revision: string;
  /** Absent when the Pack has no install record, for example a bundled Pack. */
  readonly installedAt?: string;
  readonly version?: number;
};

async function readJsonFile(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return text === undefined ? undefined : JSON.parse(text) as unknown;
}

/** Cards in `display.json` with their facts from `contents.json`. What cannot be read is skipped with a warning. */
async function readPackCards(packId: string, packDir: string): Promise<readonly InstalledPackCard[]> {
  const skip = (subject: string, reason: unknown): readonly [] => {
    console.warn(`[hypit-packs] Skipped ${subject} of "${packId}": ${reason instanceof Error ? reason.message : String(reason)}`);
    return [];
  };
  try {
    const rawDisplay = await readJsonFile(join(packDir, "display.json"));
    if (rawDisplay === undefined) return [];
    const display = parsePackDisplay(rawDisplay, undefined, { expectedPackId: packId });
    const contents = await readJsonFile(join(packDir, "contents.json")) as { readonly cards?: Readonly<Record<string, unknown>> } | undefined;
    return display.cards.flatMap(card => {
      try {
        const facts = parsePackCardContents(contents?.cards?.[card.id] ?? {}, "contents.json entry");
        const category = card.kind === "asset"
          ? (card.assetKind === "audio" ? "audio" : "asset")
          : facts.category;
        if (category === undefined) return skip(`card "${card.id}"`, "contents.json has no category for it.");
        return [{ ...card, ...facts, category }];
      } catch (error) {
        return skip(`card "${card.id}"`, error);
      }
    });
  } catch (error) {
    return skip("all cards", error);
  }
}

async function readPackCommunity(packDir: string): Promise<{ readonly community?: PackCommunity }> {
  try {
    const raw = await readJsonFile(join(packDir, "community.json"));
    return raw === undefined ? {} : { community: parsePackCommunity(raw) };
  } catch {
    return {};
  }
}

async function readInstallRecord(packDir: string): Promise<Partial<PackInstallRecord>> {
  const record = await readJsonFile(join(packDir, packInstallRecordFile)).catch(() => undefined) as Partial<PackInstallRecord> | null | undefined;
  return {
    ...(typeof record?.installedAt === "string" ? { installedAt: record.installedAt } : {}),
    ...(typeof record?.version === "number" ? { version: record.version } : {}),
  };
}

export async function scanPackComponents(
  packId: string,
  packDir: string,
): Promise<readonly PackLocalComponent[]> {
  const compDir = join(packDir, "components");
  const info = await stat(compDir).catch(() => undefined);
  if (info?.isDirectory() !== true) return [];
  const entries = (await readdir(compDir, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const components: PackLocalComponent[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
    if (entry.isFile()) {
      if (entry.name.endsWith(".d.ts")) continue;
      const ext = extname(entry.name);
      if (!codeExtensions.has(ext)) continue;
      const slug = basename(entry.name, ext);
      if (!isValidPackComponentSlug(slug)) continue;
      components.push({
        slug,
        package: packComponentPackageName(packId, slug),
        path: `components/${entry.name}`,
        kind: "file",
      });
    } else if (entry.isDirectory()) {
      const slug = entry.name;
      if (!isValidPackComponentSlug(slug)) continue;
      const dirAbs = join(compDir, slug);
      if (resolvePackComponentEntry(dirAbs) === undefined) continue;
      components.push({
        slug,
        package: packComponentPackageName(packId, slug),
        path: `components/${slug}`,
        kind: "directory",
      });
    }
  }
  return components;
}

async function scanPackAssets(packDir: string): Promise<readonly PackLocalAsset[]> {
  const assetsRoot = join(packDir, "assets");
  const info = await stat(assetsRoot).catch(() => undefined);
  if (info?.isDirectory() !== true) return [];
  const results: PackLocalAsset[] = [];

  const walk = async (dir: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const relPath = relative(assetsRoot, full).split(sep).join("/");
        const classified = classifyProjectAssetFile(relPath);
        if (classified === undefined) continue;
        const fileStat = await stat(full).catch(() => undefined);
        if (fileStat?.isFile() !== true) continue;
        results.push({
          relPath,
          name: entry.name,
          kind: classified.kind,
          mediaType: classified.mediaType,
          bytes: fileStat.size,
        });
      }
    }
  };
  await walk(assetsRoot);
  return results;
}

/** Where a file under `assets/` of a Pack is. Any path that leads elsewhere is refused. */
export function resolvePackAsset(packDir: string, path: string): { readonly absPath: string; readonly relPath: string } {
  const relPath = normalizePackAssetRelPath(path, "Pack asset path");
  const assetsRoot = resolve(packDir, "assets");
  const absPath = resolve(assetsRoot, relPath);
  const inside = relative(assetsRoot, absPath);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
    throw new Error(`Pack asset path "${path}" escapes Pack assets directory.`);
  }
  return { absPath, relPath };
}

export async function readLocalPackDirectory(packDir: string, expectedPackId?: string): Promise<LocalInstalledPack | undefined> {
  const manifestPath = join(packDir, "pack.json");
  if (!existsSync(manifestPath)) return undefined;
  let manifest: PackManifest;
  try {
    manifest = parsePackManifest(JSON.parse(await readFile(manifestPath, "utf8")));
  } catch {
    return undefined;
  }
  if (expectedPackId !== undefined && manifest.id !== expectedPackId) {
    return undefined;
  }
  const realDir = realpathSync(packDir);

  const [components, assets, cards, community, record, manifestInfo] = await Promise.all([
    scanPackComponents(manifest.id, realDir),
    scanPackAssets(realDir),
    readPackCards(manifest.id, realDir),
    readPackCommunity(realDir),
    readInstallRecord(realDir),
    stat(manifestPath),
  ]);
  const hasSkill = existsSync(join(realDir, "SKILL.md"));
  const hasTimeline = existsSync(join(realDir, projectTimelineFile));
  const hasCanvas = existsSync(join(realDir, projectCanvasFile));
  const scriptsInfo = await stat(join(realDir, "scripts")).catch(() => undefined);
  const hasScripts = scriptsInfo?.isDirectory() === true;

  return {
    id: manifest.id,
    directory: realDir,
    manifest,
    components,
    assets,
    cards,
    revision: Math.trunc(manifestInfo.mtimeMs).toString(36),
    ...community,
    ...record,
    slots: {
      hasSkill,
      hasComponents: components.length > 0,
      hasAssets: assets.length > 0,
      hasTimeline,
      hasCanvas,
      hasScripts,
      componentCount: components.length,
      assetCount: assets.length,
    },
  };
}

export async function scanLocalPacksDirectory(packsDir: string): Promise<Map<string, LocalInstalledPack>> {
  const result = new Map<string, LocalInstalledPack>();
  const info = await stat(packsDir).catch(() => undefined);
  if (info?.isDirectory() !== true) return result;
  const entries = (await readdir(packsDir, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
    if (!isValidRemotePackId(entry.name)) continue;
    const candidate = join(packsDir, entry.name);
    const targetStat = await stat(candidate).catch(() => undefined);
    if (targetStat?.isDirectory() !== true) continue;
    const pack = await readLocalPackDirectory(candidate, entry.name);
    if (pack !== undefined) {
      result.set(pack.id, pack);
    }
  }
  return result;
}
