#!/usr/bin/env node
/**
 * Build, pack, and strictly validate a Hypit Global Library distribution tree (`catalog/index.json`,
 * `.tgz` component package archives with SHA-256 + byte counts, and asset manifests) ready for
 * static CDN hosting (e.g. `https://library.hypit.ai`).
 *
 * Usage:
 *   node scripts/pack-library.mjs --validate-only packages/application/catalog/index.json
 *   node scripts/pack-library.mjs \
 *     --catalog path/to/source-catalog.json \
 *     --out path/to/dist-library \
 *     --package packages/ranking-board \
 *     --assets-dir path/to/assets \
 *     --base-url https://library.hypit.ai/
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";

const { parseCatalogIndex } = await import(
  pathToFileURL(resolve("packages/application/dist/node/index.js")).href
);
const { resolveLibraryPackageEntry, safeLibraryPackageDirName } = await import(
  pathToFileURL(resolve("packages/project/dist/node/index.js")).href
);

function parseArgs(argv) {
  const result = {
    catalog: "packages/application/catalog/index.json",
    out: undefined,
    baseUrl: undefined,
    assetsDir: undefined,
    packages: [],
    validateOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--validate-only") {
      result.validateOnly = true;
      if (argv[i + 1] && !argv[i + 1].startsWith("--")) result.catalog = argv[++i];
    } else if (arg === "--catalog") {
      result.catalog = argv[++i];
    } else if (arg === "--out") {
      result.out = argv[++i];
    } else if (arg === "--base-url") {
      result.baseUrl = argv[++i];
    } else if (arg === "--assets-dir") {
      result.assetsDir = argv[++i];
    } else if (arg === "--package") {
      result.packages.push(argv[++i]);
    } else if (arg === "--help" || arg === "-h") {
      console.log([
        "Usage:",
        "  node scripts/pack-library.mjs --validate-only [catalog.json]",
        "  node scripts/pack-library.mjs --catalog <in.json> --out <dir> [--package <pkgDir>...] [--assets-dir <dir>] [--base-url <url>]",
      ].join("\n"));
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return result;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function shouldIncludePackageFile(rootDir, fullPath) {
  if (fullPath === rootDir) return true;
  const name = basename(fullPath);
  if (
    name === "node_modules"
    || name === ".git"
    || name === ".DS_Store"
    || name === ".turbo"
    || name === ".hypit-library.json"
    || name === "test"
    || name === "tests"
    || name === "tsconfig.json"
    || (name.startsWith("tsconfig.") && name.endsWith(".json"))
    || name.endsWith(".tsbuildinfo")
  ) {
    return false;
  }
  return true;
}

async function collectFiles(rootDir, currentDir = rootDir, out = []) {
  const entries = (await readdir(currentDir, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    if (!shouldIncludePackageFile(rootDir, full)) continue;
    if (entry.isDirectory()) {
      await collectFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function encodeOctal(value, length) {
  return value.toString(8).padStart(length - 1, "0") + "\0";
}

function buildTarHeader(name, size, typeFlag = "0") {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, "utf8");
  if (nameBuf.length > 100) {
    // Emit PAX extended header before the file header when path exceeds 100 bytes.
    const recordBody = `path=${name}\n`;
    let totalLen = recordBody.length + 2;
    while (String(totalLen).length + 1 + recordBody.length !== totalLen) {
      totalLen = String(totalLen).length + 1 + recordBody.length;
    }
    const paxPayload = Buffer.from(`${totalLen} ${recordBody}`, "utf8");
    const paxHeader = buildTarHeader("PaxHeaders/entry", paxPayload.length, "x");
    const paxPad = Buffer.alloc((512 - (paxPayload.length % 512)) % 512, 0);
    const shortName = name.slice(-99);
    return Buffer.concat([paxHeader, paxPayload, paxPad, buildTarHeader(shortName, size, typeFlag)]);
  }
  nameBuf.copy(header, 0);
  Buffer.from(encodeOctal(typeFlag === "5" ? 0o755 : 0o644, 8), "ascii").copy(header, 100);
  Buffer.from(encodeOctal(0, 8), "ascii").copy(header, 108);
  Buffer.from(encodeOctal(0, 8), "ascii").copy(header, 116);
  Buffer.from(encodeOctal(size, 12), "ascii").copy(header, 124);
  Buffer.from(encodeOctal(0, 12), "ascii").copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  Buffer.from("ustar\0", "ascii").copy(header, 257);
  Buffer.from("00", "ascii").copy(header, 263);
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  Buffer.from(`${checksum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(header, 148);
  return header;
}

/** Deterministic POSIX ustar `.tgz` archive (compatible with `extractTarGzSafely`). */
async function packPackageDirToTgz(packageDir) {
  const files = await collectFiles(packageDir);
  const chunks = [];
  for (const file of files) {
    const rel = relative(packageDir, file).split(sep).join("/");
    const content = await readFile(file);
    const header = buildTarHeader(`package/${rel}`, content.length, "0");
    const pad = Buffer.alloc((512 - (content.length % 512)) % 512, 0);
    chunks.push(header, content, pad);
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks), { level: 9, mtime: 0 });
}

async function inspectPackageOfferings(packageDir, pkgName) {
  const pkgJsonPath = join(packageDir, "package.json");
  const pkgJson = JSON.parse(await readFile(pkgJsonPath, "utf8"));
  const distEntry = typeof pkgJson.exports?.["./hypit"] === "string"
    ? resolve(packageDir, pkgJson.exports["./hypit"])
    : typeof pkgJson.exports?.["./hypit"]?.default === "string"
      ? resolve(packageDir, pkgJson.exports["./hypit"].default)
      : undefined;
  if (!distEntry || !existsSync(distEntry)) return undefined;
  const imported = await import(pathToFileURL(distEntry).href);
  const raw = imported.hypitPackage ?? imported.default;
  const mod = raw && typeof raw.toHypitPackage === "function" ? raw.toHypitPackage(pkgName) : raw;
  if (!mod || !Array.isArray(mod.catalog)) return undefined;
  const byId = new Map();
  for (const entry of mod.catalog) {
    byId.set(entry.id, entry);
  }
  return byId;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const catalogPath = resolve(args.catalog);
  const raw = JSON.parse(await readFile(catalogPath, "utf8"));

  if (args.validateOnly) {
    const parsed = parseCatalogIndex(raw, args.baseUrl, { strict: true });
    for (const [pkgName, pkg] of Object.entries(parsed.packages)) {
      if (pkg.bundled !== true && !pkg.tarballUrl) {
        throw new Error(`Non-bundled package ${pkgName}@${pkg.version} is missing tarballUrl.`);
      }
      if (pkg.tarballUrl && !pkg.sha256) {
        throw new Error(`Package ${pkgName}@${pkg.version} with tarballUrl must declare sha256.`);
      }
    }
    console.log(
      `[pack-library] VALID ${catalogPath}: ${Object.keys(parsed.packages).length} packages, `
      + `${Object.keys(parsed.assets).length} assets, ${parsed.cards.length} cards`,
    );
    return;
  }

  if (!args.out) {
    throw new Error("--out <dir> is required unless --validate-only is specified.");
  }
  const outDir = resolve(args.out);
  const packagesOut = join(outDir, "packages");
  const assetsOut = join(outDir, "assets");
  const catalogOut = join(outDir, "catalog", "index.json");
  await mkdir(dirname(catalogOut), { recursive: true });

  const catalog = structuredClone(raw);
  const offeringsByPkg = new Map();

  for (const rawPkgDir of args.packages) {
    const pkgDir = resolve(rawPkgDir);
    const pkgJson = JSON.parse(await readFile(join(pkgDir, "package.json"), "utf8"));
    const pkgName = pkgJson.name;
    const version = pkgJson.version;
    if (typeof pkgName !== "string" || typeof version !== "string") {
      throw new Error(`${pkgDir}/package.json must declare name and version.`);
    }
    if (resolveLibraryPackageEntry(pkgDir, pkgJson) === undefined) {
      throw new Error(`Package ${pkgName} at ${pkgDir} has no valid ./hypit entry.`);
    }
    const tgz = await packPackageDirToTgz(pkgDir);
    const archiveName = `${safeLibraryPackageDirName(pkgName)}-${version}.tgz`;
    await mkdir(packagesOut, { recursive: true });
    await writeFile(join(packagesOut, archiveName), tgz);
    const prev = catalog.packages[pkgName] ?? {};
    catalog.packages[pkgName] = {
      ...prev,
      version,
      tarballUrl: `../packages/${archiveName}`,
      sha256: sha256(tgz),
      bytes: tgz.byteLength,
    };
    const offerings = await inspectPackageOfferings(pkgDir, pkgName);
    if (offerings !== undefined) offeringsByPkg.set(pkgName, offerings);
  }

  if (args.assetsDir) {
    const srcAssetsRoot = resolve(args.assetsDir);
    for (const [assetId, asset] of Object.entries(catalog.assets ?? {})) {
      const relUrl = String(asset.url ?? "");
      if (relUrl.startsWith("http://") || relUrl.startsWith("https://")) continue;
      const cleaned = relUrl.replace(/^\.\.\//u, "").replace(/^assets\//u, "");
      const candidate = join(srcAssetsRoot, cleaned);
      if (!existsSync(candidate)) {
        throw new Error(`Asset ${assetId} source file not found at ${candidate}`);
      }
      const bytes = await readFile(candidate);
      const dest = join(assetsOut, cleaned);
      await mkdir(dirname(dest), { recursive: true });
      await cp(candidate, dest);
      catalog.assets[assetId] = {
        ...asset,
        url: `../assets/${cleaned.split(sep).join("/")}`,
        bytes: bytes.byteLength,
        sha256: sha256(bytes),
      };
    }
  }

  // Enrich & verify card metadata against loaded package offerings.
  for (const card of catalog.cards ?? []) {
    if (card.kind === "asset") continue;
    const offerings = offeringsByPkg.get(card.package);
    if (offerings === undefined) continue;
    const offering = offerings.get(card.offering);
    if (offering === undefined) {
      throw new Error(`Card "${card.id}" references missing offering "${card.offering}" in ${card.package}.`);
    }
    if (card.kind === "process" && card.scopes === undefined && Array.isArray(offering.value?.scopes)) {
      card.scopes = offering.value.scopes;
    }
    if (card.kind === "adjust" && card.onItem === undefined && offering.value?.onItem?.medium) {
      card.onItem = offering.value.onItem.medium;
    }
  }

  catalog.updatedAt = new Date().toISOString();

  // Strict validation on final output (resolve against baseUrl when provided, else synthetic CDN root).
  const validationBase = args.baseUrl
    ? new URL("catalog/index.json", args.baseUrl.endsWith("/") ? args.baseUrl : `${args.baseUrl}/`).href
    : "https://library.hypit.ai/catalog/index.json";
  const validated = parseCatalogIndex(catalog, validationBase, { strict: true });
  for (const [pkgName, pkg] of Object.entries(validated.packages)) {
    if (pkg.bundled !== true && (!pkg.tarballUrl || !pkg.sha256)) {
      throw new Error(`Non-bundled package ${pkgName}@${pkg.version} requires tarballUrl and sha256.`);
    }
  }

  await writeFile(catalogOut, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  const info = await stat(catalogOut);
  console.log(
    `[pack-library] BUILT ${catalogOut} (${info.size} bytes): `
    + `${Object.keys(validated.packages).length} packages, `
    + `${Object.keys(validated.assets).length} assets, ${validated.cards.length} cards`,
  );
}

main().catch(error => {
  console.error(`[pack-library] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
