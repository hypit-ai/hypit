import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { link, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import { genericFontFamilies, projectFontExtensions, readProjectFontSource, type ProjectFontEntry } from "../fonts.js";
import type { ProjectHostContext } from "../host.js";
import { prepareNodeProjectFile } from "./files.js";
import { createNodeProjectPackageResolver, declaredNodeProjectPackages } from "./packages.js";

const fontDirectory = "fonts";
export const maximumProjectFontBytes = 32 * 1024 * 1024;
const fileExtensions = new Set<string>(projectFontExtensions);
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

function fileEntry(source: string, availability: ProjectFontEntry["availability"]): ProjectFontEntry {
  return { source, label: basename(source, extname(source)), kind: "file", availability };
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

export async function observeNodeProjectFonts(project: Pick<ProjectHostContext, "boundary" | "files">,
  selected: readonly string[] = []): Promise<readonly ProjectFontEntry[]> {
  const root = project.boundary.root;
  const installed = createNodeProjectPackageResolver(root);
  const entries = new Map<string, ProjectFontEntry>();
  const add = (entry: ProjectFontEntry) => entries.set(entry.source, entry);
  const familiesPromise = readSystemFamilies();
  const addFile = (source: string, keepMissing: boolean) => {
    const parsed = readProjectFontSource(source);
    if (parsed.kind !== "file") return;
    try {
      project.files.resolve(parsed.path);
      add(fileEntry(source, "available"));
    } catch {
      if (keepMissing) add(fileEntry(source, "missing"));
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
  const directory = await prepareNodeProjectFile(root, `${fontDirectory}/.catalog`).catch(error => {
    if (!missing(error)) throw error;
  });
  if (directory !== undefined) {
    const files = await readdir(dirname(directory.address), { recursive: true, withFileTypes: true });
    const prefix = dirname(directory.address);
    for (const file of files) {
      if (!file.isFile() || !fileExtensions.has(extname(file.name).toLowerCase())) continue;
      const path = join(file.parentPath, file.name).slice(prefix.length + 1).split(process.platform === "win32" ? "\\" : "/").join("/");
      try { addFile(`./${fontDirectory}/${path}`, false); } catch { /* An invalid external filename is not a font reference. */ }
    }
  }
  const families = await familiesPromise;
  for (const name of genericFontFamilies) add({ source: name, label: name, kind: "family", availability: "available" });
  for (const name of families?.values() ?? []) add({ source: name, label: name, kind: "family", availability: "available" });
  for (const source of selected) {
    if (entries.has(source)) continue;
    const parsed = readProjectFontSource(source);
    switch (parsed.kind) {
      case "file": addFile(source, true); break;
      case "fontsource": addPackage(source, true); break;
      case "family": add({ source, label: source, kind: "family",
        availability: families?.has(source.toLowerCase()) ? "available" : "unverified" }); break;
    }
  }
  return [...entries.values()].sort((a, b) => a.label.localeCompare(b.label) || a.source.localeCompare(b.source));
}

/** Explicitly copy one font into the Project, publishing the complete file under a unique path. */
export async function importNodeProjectFont(project: Pick<ProjectHostContext, "boundary" | "files">, name: string, bytes: Uint8Array): Promise<ProjectFontEntry> {
  const extension = extname(name).toLowerCase();
  const stem = basename(name, extname(name));
  const root = project.boundary.root;
  if (!hasFontHeader(extension, bytes)) throw new Error("请选择有效的 WOFF、WOFF2、TTF 或 OTF 字体文件，最大 32 MiB。");
  if (name.includes("/") || name.includes("\\") || stem.trim() === "" || stem.startsWith(".")) throw new Error("字体文件名无效。");
  const desired = `${fontDirectory}/${stem}${extension}`;
  readProjectFontSource(`./${desired}`);
  const output = await prepareNodeProjectFile(root, `${fontDirectory}/.catalog`, { label: "Project font", createDirectories: true });
  const directory = dirname(output.address);
  const stage = await mkdtemp(join(directory, ".font-import-"));
  const stagingFile = join(stage, "font");
  try {
    await writeFile(stagingFile, bytes, { flag: "wx" });
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
    for (let index = 0; ; index += 1) {
      const suffix = index === 0 ? "" : index === 1 ? `-${hash}` : `-${hash}-${index}`;
      const path = `${fontDirectory}/${stem}${suffix}${extension}`;
      try {
        // Use the requested leaf inside the validated font directory so an existing link remains untouched.
        await link(stagingFile, join(directory, basename(path)));
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        const present = project.files.resolve(path);
        if (present.path !== path || present.size !== bytes.byteLength
          || !Buffer.from(project.files.read(path, maximumProjectFontBytes).bytes).equals(bytes)) continue;
      }
      return fileEntry(`./${path}`, "available");
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
