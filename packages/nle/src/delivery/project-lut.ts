import { readFileSync } from "node:fs";
import { pictureLut3dMaximumSize, type PictureLut3d } from "@hypit/picture-program";
import type { ProjectAssetCatalog } from "@hypit/media/asset/service";
import { ProjectFileReads, type ProjectFiles } from "@hypit/project";
import type { NleCompilationCache } from "./compilation-cache.js";

type Rgb = readonly [number, number, number];

function readCube(text: string): PictureLut3d {
  let size: number | undefined;
  let minimum: Rgb = [0, 0, 0];
  let maximum: Rgb = [1, 1, 1];
  const headers = new Set<string>();
  const rgb: number[] = [];
  const lines = text.split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    const entry = line.trim();
    if (/^TITLE\s+"[^"]*"\s*(?:#.*)?$/u.test(entry)) continue;
    const content = entry.split("#", 1)[0]!.trim();
    if (!content) continue;
    const [first, ...rest] = content.split(/\s+/u) as [string, ...string[]];
    const fail = (reason: string): never => { throw new Error(`line ${index + 1} ${reason}`); };
    if (["LUT_3D_SIZE", "DOMAIN_MIN", "DOMAIN_MAX", "LUT_3D_INPUT_RANGE"].includes(first)) {
      if (rgb.length > 0 || headers.has(first)) fail(`misplaces or repeats ${first}.`);
      headers.add(first);
      const values = parseNumbers(rest);
      if (first === "LUT_3D_SIZE") {
        const side = values[0]!;
        if (values.length !== 1 || !Number.isInteger(side) || side < 2 || side > pictureLut3dMaximumSize) {
          fail(`requires LUT_3D_SIZE between 2 and ${pictureLut3dMaximumSize}.`);
        }
        size = side;
      } else if (first === "LUT_3D_INPUT_RANGE") {
        if (values.length !== 2 || headers.has("DOMAIN_MIN") || headers.has("DOMAIN_MAX")) {
          fail("requires one input domain.");
        }
        minimum = [values[0]!, values[0]!, values[0]!];
        maximum = [values[1]!, values[1]!, values[1]!];
      } else {
        if (values.length !== 3 || headers.has("LUT_3D_INPUT_RANGE")) fail(`requires three ${first} values.`);
        if (first === "DOMAIN_MIN") minimum = [values[0]!, values[1]!, values[2]!];
        else maximum = [values[0]!, values[1]!, values[2]!];
      }
      continue;
    }
    const sample = parseNumbers([first, ...rest]);
    if (size === undefined || sample.length !== 3) fail("requires an RGB row after LUT_3D_SIZE.");
    if (rgb.length >= size! ** 3 * 3) fail("has more rows than LUT_3D_SIZE declares.");
    rgb.push(...sample);
  }
  if (size === undefined || rgb.length !== size ** 3 * 3) throw new Error("LUT_3D_SIZE does not match the RGB table.");
  if (!minimum.every((value, channel) => Math.fround(maximum[channel]! - value) > 0
    && Number.isFinite(Math.fround(maximum[channel]! - value)))) {
    throw new Error("each input domain minimum must be lower than its maximum.");
  }
  return { size, minimum, maximum, rgb };
}

function parseNumbers(values: readonly string[]): number[] {
  if (!values.every(value => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value))) return [];
  const numbers = values.map(value => Math.fround(Number(value)));
  return numbers.every(Number.isFinite) ? numbers : [];
}

export type ResolveNleLut = (path: string, ownerPackage?: string) => PictureLut3d;

/** Close a project-owned or component-bundled .cube LUT to a 3D table once per prepared NLE compilation. */
export function createProjectLutResolver(
  files: ProjectFiles,
  cache?: NleCompilationCache,
  assets?: ProjectAssetCatalog,
  resolvePackageResource?: (packageName: string, path: string, mediaType?: string) => {
    readonly address: string;
    readonly mediaType: string;
    readonly size?: number;
  },
): ResolveNleLut {
  const tables = new Map<string, PictureLut3d>();
  const fileReads = cache !== undefined && files instanceof ProjectFileReads ? files : undefined;
  const indexedLuts = new Set(
    (assets?.entries ?? [])
      .filter(entry => entry.state === "available" && entry.kind === "lut")
      .map(entry => entry.reference.path),
  );
  return (path, ownerPackage) => {
    const normalized = path.startsWith("./") ? path.slice(2) : path;
    try {
      if (!/\.cube$/iu.test(normalized)) throw new Error("a .cube file is required.");
      if (ownerPackage !== undefined) {
        if (resolvePackageResource === undefined) {
          throw new Error(`bundled LUT requires package resource access for ${ownerPackage}.`);
        }
        const resolved = resolvePackageResource(ownerPackage, normalized, "text/plain");
        const cacheKey = `pkg:${resolved.address}`;
        const cached = tables.get(cacheKey);
        if (cached !== undefined) return cached;
        const table = readCube(readFileSync(resolved.address, "utf8"));
        tables.set(cacheKey, table);
        return table;
      }
      const target = indexedLuts.has(normalized) ? normalized : normalized;
      const cached = tables.get(target);
      if (cached !== undefined) {
        files.resolve(target);
        return cached;
      }
      if (cache !== undefined && fileReads !== undefined) {
        const shared = cache.readLut(target, fileReads);
        if (shared !== undefined) {
          tables.set(target, shared);
          return shared;
        }
        const { value: table, dependencies } = fileReads.capture(() =>
          readCube(new TextDecoder().decode(fileReads.read(target, 32 * 1024 * 1024).bytes)));
        cache.writeLut(target, dependencies, table);
        tables.set(target, table);
        return table;
      }
      const table = readCube(new TextDecoder().decode(files.read(target, 32 * 1024 * 1024).bytes));
      tables.set(target, table);
      return table;
    } catch (cause) {
      const missing = cause instanceof Error && "code" in cause && cause.code === "ENOENT";
      const reason = missing ? "file not found." : (cause instanceof Error ? cause.message : String(cause));
      throw new Error(`LUT "${ownerPackage !== undefined ? `${ownerPackage}:${path}` : path}": ${reason}`, { cause });
    }
  };
}
