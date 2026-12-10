import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import type { NodeProjectAssetService } from "@hypit/media/asset/service/node";
import { genericFontFamilies, readProjectFontSource, type ProjectFontEntry } from "../fonts.js";
import type { ProjectHostContext } from "../host.js";
import { createNodeProjectPackageResolver, declaredNodeProjectPackages } from "./packages.js";

export const maximumProjectFontBytes = 32 * 1024 * 1024;
const fontPackage = /^@fontsource(?:-variable)?\/[a-z0-9][a-z0-9-]*$/u;
const run = promisify(execFile);

let systemFonts: { at: number; families: Promise<ReadonlyMap<string, string> | undefined> } | undefined;
function readSystemFamilies() {
  if (systemFonts !== undefined && Date.now() - systemFonts.at < 60_000) return systemFonts.families;
  const families = (async () => {
    const options = { timeout: 4000, maxBuffer: 1024 * 1024, windowsHide: true };
    let names: unknown;
    if (process.platform === "darwin") {
      const result = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e",
        'ObjC.import("AppKit"); JSON.stringify(ObjC.deepUnwrap($.NSFontManager.sharedFontManager.availableFontFamilies));'], options);
      names = JSON.parse(result.stdout);
    } else if (process.platform === "win32") {
      const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Drawing; (New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name }"], options);
      names = result.stdout.split(/\r?\n/u);
    } else {
      const result = await run("fc-list", ["--format", "%{family}\n"], options);
      names = result.stdout.split(/[\n,]/u);
    }
    if (!Array.isArray(names) || names.length === 0) return;
    const result = new Map<string, string>();
    for (const value of names) {
      if (typeof value !== "string") continue;
      const name = value.trim();
      if (name.startsWith(".")) continue;
      try {
        if (readProjectFontSource(name).kind === "family") result.set(name.toLowerCase(), name);
      } catch { /* CSS family names must belong to the portable reference grammar. */ }
    }
    return result.size === 0 ? undefined : result;
  })().catch(() => undefined);
  systemFonts = { at: Date.now(), families };
  return families;
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function fileEntry(source: string, availability: ProjectFontEntry["availability"], label?: string): ProjectFontEntry {
  return { source, label: label ?? basename(source, extname(source)), kind: "file", availability };
}

function hasFontHeader(extension: string, bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12 || bytes.byteLength > maximumProjectFontBytes) return false;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = header.getUint32(0);
  if (extension === ".woff" || extension === ".woff2") {
    const isWoff2 = extension === ".woff2";
    return bytes.byteLength >= (isWoff2 ? 48 : 44) && signature === (isWoff2 ? 0x774f4632 : 0x774f4646)
      && header.getUint32(8) === bytes.byteLength && header.getUint16(12) > 0;
  }
  if (extension === ".otf" ? signature !== 0x4f54544f
    : extension !== ".ttf" || signature !== 0x00010000 && signature !== 0x74727565) return false;
  const tables = header.getUint16(4);
  if (tables === 0 || 12 + 16 * tables > bytes.byteLength) return false;
  for (let index = 0; index < tables; index += 1) {
    const entry = 12 + 16 * index;
    if (header.getUint32(entry + 8) + header.getUint32(entry + 12) > bytes.byteLength) return false;
  }
  return true;
}

export async function observeNodeProjectFonts(project: Pick<ProjectHostContext, "boundary" | "files" | "assets">,
  selected: readonly string[] = []): Promise<readonly ProjectFontEntry[]> {
  const root = project.boundary.root;
  const installed = createNodeProjectPackageResolver(root);
  const entries = new Map<string, ProjectFontEntry>();
  const add = (entry: ProjectFontEntry) => entries.set(entry.source, entry);
  const familiesPromise = readSystemFamilies();
  const addFile = (source: string, keepMissing: boolean, label?: string) => {
    const parsed = readProjectFontSource(source);
    if (parsed.kind !== "file") return;
    try {
      project.files.resolve(parsed.path);
      add(fileEntry(source, "available", label));
    } catch {
      if (keepMissing) add(fileEntry(source, "missing", label));
    }
  };
  const addPackage = (source: string, keepMissing: boolean) => {
    const name = source.split("/").at(-1)!;
    try {
      const metadata = JSON.parse(readFileSync(installed(source, "metadata.json", `Font ${source}`), "utf8")) as { family?: unknown };
      add({ source, kind: "fontsource", availability: "available",
        label: typeof metadata.family === "string" && metadata.family.trim() !== "" ? metadata.family : name });
    } catch {
      if (keepMissing) add({ source, label: name, kind: "fontsource", availability: "missing" });
    }
  };
  for (const name of declaredNodeProjectPackages(root)) if (fontPackage.test(name)) addPackage(name, false);
  const indexedFonts = await project.assets.listAssets({ kinds: ["font"] });
  for (const entry of indexedFonts) {
    if (entry.state !== "available") continue;
    const source = `./${entry.reference.path}`;
    try { addFile(source, false, entry.displayName); } catch { /* Ignore paths outside the portable font reference grammar. */ }
  }
  const families = await familiesPromise;
  for (const name of genericFontFamilies) add({ source: name, label: name, kind: "family", availability: "available" });
  for (const name of families?.values() ?? []) add({ source: name, label: name, kind: "family", availability: "available" });
  for (const source of selected) {
    if (entries.has(source)) continue;
    const parsed = readProjectFontSource(source);
    switch (parsed.kind) {
      case "asset": add({ source, label: parsed.slot, kind: "file", availability: "available" }); break;
      case "file": addFile(source, true); break;
      case "fontsource": addPackage(source, true); break;
      case "family": add({ source, label: source, kind: "family",
        availability: families?.has(source.toLowerCase()) ? "available" : "unverified" }); break;
    }
  }
  return [...entries.values()].sort((a, b) => a.label.localeCompare(b.label) || a.source.localeCompare(b.source));
}

/** Explicitly adopt one font file into Project Assets, avoiding duplicate copies of identical bytes. */
export async function importNodeProjectFont(project: Pick<ProjectHostContext, "boundary" | "files" | "assets">, name: string, bytes: Uint8Array): Promise<ProjectFontEntry> {
  const extension = extname(name).toLowerCase();
  const stem = basename(name, extname(name));
  if (!hasFontHeader(extension, bytes)) throw new Error("请选择有效的 WOFF、WOFF2、TTF 或 OTF 字体文件，最大 32 MiB。");
  if (name.includes("/") || name.includes("\\") || stem.trim() === "" || stem.startsWith(".")) throw new Error("字体文件名无效。");
  const service = project.assets as Partial<NodeProjectAssetService>;
  if (typeof service.adoptAsset !== "function") throw new Error("Project Asset Service does not support font adoption.");
  const existingFonts = await project.assets.listAssets({ kinds: ["font"] });
  for (const entry of existingFonts) {
    if (entry.state !== "available" || entry.family !== undefined || entry.size !== bytes.byteLength) continue;
    try {
      const current = project.files.read(entry.reference.path, maximumProjectFontBytes).bytes;
      if (Buffer.from(current).equals(bytes)) return fileEntry(`./${entry.reference.path}`, "available", entry.displayName);
    } catch { /* Continue checking other indexed fonts. */ }
  }
  const stage = await mkdtemp(join(tmpdir(), "hypit-font-import-"));
  const stagingFile = join(stage, `${stem}${extension}`);
  try {
    await writeFile(stagingFile, bytes, { flag: "wx" });
    const adopted = await service.adoptAsset({ sourcePath: stagingFile, sourceName: `${stem}${extension}` });
    const entry = adopted.catalog.entries.find(item => item.state === "available" && item.reference.path === adopted.reference.path);
    const label = entry !== undefined && entry.state === "available" ? entry.displayName : undefined;
    return fileEntry(`./${adopted.reference.path}`, "available", label);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
