import { readFileSync } from "node:fs";

function readReleaseVersion(): string {
  for (const relativePath of ["../package.json", "./package.json", "../../package.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8")) as {
        readonly name?: string;
        readonly version?: string;
      };
      if (parsed.name === "@hypit/hypit" && typeof parsed.version === "string" && parsed.version.length > 0) {
        return parsed.version;
      }
    } catch {
      // Try next candidate manifest path.
    }
  }
  return "1.0.0";
}

/** The Hypit distribution release this module belongs to, from the root package manifest. */
export const hypitRelease: string = readReleaseVersion();

type ParsedSemver = {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
};

function parseSemver(raw: string): ParsedSemver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(raw.trim());
  if (match === null) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split("."),
  };
}

/** SemVer 2.0.0 comparison returning -1, 0, 1, or undefined when either release is non-semver and unequal. */
export function compareReleaseVersions(left: string, right: string): -1 | 0 | 1 | undefined {
  if (left.trim() === right.trim()) return 0;
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (a === undefined || b === undefined) return undefined;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/u.test(ai);
    const bNum = /^\d+$/u.test(bi);
    if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export type HostReleaseRelation = "match" | "host-newer" | "cli-newer" | "different";

export function hostReleaseRelation(hostRelease: string, cliRelease = hypitRelease): HostReleaseRelation {
  if (hostRelease.trim() === cliRelease.trim()) return "match";
  const cmp = compareReleaseVersions(hostRelease, cliRelease);
  if (cmp === undefined) return "different";
  return cmp > 0 ? "host-newer" : cmp < 0 ? "cli-newer" : "match";
}
