import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { assertSystemFontFamily, genericFontFamilies, isSystemFontFamily, type SystemFontEntry } from "../fonts.js";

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
      if (isSystemFontFamily(name)) result.set(name.toLowerCase(), name);
    }
    return result.size === 0 ? undefined : result;
  })().catch(() => undefined);
  systemFonts = { at: Date.now(), families };
  return families;
}

/** Observe CSS generic font families and OS-installed system font families. Project font files are observed via ProjectAssetService. */
export async function observeSystemFontFamilies(
  selected: readonly string[] = [],
): Promise<readonly SystemFontEntry[]> {
  const entries = new Map<string, SystemFontEntry>();
  const add = (entry: SystemFontEntry) => entries.set(entry.family, entry);
  const families = await readSystemFamilies();
  for (const name of genericFontFamilies) add({ family: name, label: name, availability: "available" });
  for (const name of families?.values() ?? []) add({ family: name, label: name, availability: "available" });
  for (const raw of selected) {
    const family = assertSystemFontFamily(raw);
    if (entries.has(family)) continue;
    add({
      family,
      label: family,
      availability: families?.has(family.toLowerCase()) ? "available" : "unverified",
    });
  }
  return [...entries.values()].sort((a, b) => a.label.localeCompare(b.label) || a.family.localeCompare(b.family));
}
