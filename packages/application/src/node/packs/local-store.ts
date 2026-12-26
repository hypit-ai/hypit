import { existsSync, realpathSync } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative, sep } from "node:path";
import { inferAudiovisualMediaType } from "@hypit/media";
import {
  isValidPackComponentSlug,
  isValidPackId,
  packComponentPackageName,
  projectCanvasFile,
  projectTimelineFile,
} from "@hypit/project";
import { resolvePackComponentEntry } from "@hypit/project/node";
import type {
  PackAssetKind,
  PackLocalAsset,
  PackLocalComponent,
  PackManifest,
  PackSlotsSummary,
} from "../../packs.js";
import { parsePackManifest } from "./parse.js";

const codeExtensions = new Set([".tsx", ".ts", ".mjs", ".js"]);

export type LocalInstalledPack = {
  readonly id: string;
  readonly directory: string;
  readonly linked: boolean;
  readonly manifest: PackManifest;
  readonly slots: PackSlotsSummary;
  readonly components: readonly PackLocalComponent[];
  readonly assets: readonly PackLocalAsset[];
  readonly hasSharedComponents: boolean;
};

export function classifyPackAssetFile(relPath: string): { readonly kind: PackAssetKind; readonly mediaType: string } | undefined {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".lottie.json") || lower.endsWith(".lottie")) {
    return { kind: "lottie", mediaType: "application/json" };
  }
  const ext = extname(lower);
  if (ext === ".cube") return { kind: "lut", mediaType: "text/plain; charset=utf-8" };
  if (ext === ".woff2") return { kind: "font", mediaType: "font/woff2" };
  if (ext === ".woff") return { kind: "font", mediaType: "font/woff" };
  if (ext === ".ttf") return { kind: "font", mediaType: "font/ttf" };
  if (ext === ".otf") return { kind: "font", mediaType: "font/otf" };
  if (ext === ".glb") return { kind: "model-3d", mediaType: "model/gltf-binary" };
  if (ext === ".gltf") return { kind: "model-3d", mediaType: "model/gltf+json" };
  if (ext === ".csv") return { kind: "data", mediaType: "text/csv; charset=utf-8" };
  if (ext === ".srt") return { kind: "data", mediaType: "application/x-subrip" };
  if (ext === ".vtt") return { kind: "data", mediaType: "text/vtt; charset=utf-8" };
  if (ext === ".json") return { kind: "data", mediaType: "application/json" };
  const av = inferAudiovisualMediaType(relPath);
  if (av !== undefined) {
    if (av.startsWith("video/")) return { kind: "video", mediaType: av };
    if (av.startsWith("audio/")) return { kind: "audio", mediaType: av };
    if (av.startsWith("image/")) return { kind: "image", mediaType: av };
  }
  return undefined;
}

async function scanPackComponents(
  packId: string,
  packDir: string,
): Promise<{ readonly components: readonly PackLocalComponent[]; readonly hasShared: boolean }> {
  const compDir = join(packDir, "components");
  const info = await stat(compDir).catch(() => undefined);
  if (info?.isDirectory() !== true) return { components: [], hasShared: false };
  const entries = (await readdir(compDir, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const components: PackLocalComponent[] = [];
  let hasShared = false;
  for (const entry of entries) {
    if (entry.name === "_shared" && entry.isDirectory()) {
      hasShared = true;
      continue;
    }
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
  return { components, hasShared };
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
        const classified = classifyPackAssetFile(relPath);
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
  const linkInfo = await lstat(packDir).catch(() => undefined);
  const linked = linkInfo?.isSymbolicLink() === true;
  const realDir = realpathSync(packDir);

  const [{ components, hasShared }, assets] = await Promise.all([
    scanPackComponents(manifest.id, realDir),
    scanPackAssets(realDir),
  ]);
  const hasSkill = existsSync(join(realDir, "SKILL.md"));
  const hasTimeline = existsSync(join(realDir, projectTimelineFile));
  const hasCanvas = existsSync(join(realDir, projectCanvasFile));
  const scriptsInfo = await stat(join(realDir, "scripts")).catch(() => undefined);
  const hasScripts = scriptsInfo?.isDirectory() === true;

  return {
    id: manifest.id,
    directory: realDir,
    linked,
    manifest,
    components,
    assets,
    hasSharedComponents: hasShared,
    slots: {
      hasSkill,
      hasComponents: components.length > 0,
      hasAssets: assets.length > 0,
      hasTimeline,
      hasCanvas,
      hasScripts,
      componentCount: components.length,
      assetCount: assets.length,
      cardCount: manifest.cards?.length ?? 0,
    },
  };
}

export async function scanLocalPacksDirectory(packsDir: string): Promise<ReadonlyMap<string, LocalInstalledPack>> {
  const result = new Map<string, LocalInstalledPack>();
  const info = await stat(packsDir).catch(() => undefined);
  if (info?.isDirectory() !== true) return result;
  const entries = (await readdir(packsDir, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
    if (!isValidPackId(entry.name)) continue;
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
