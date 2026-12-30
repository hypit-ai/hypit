import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { discoverProjectComponents } from "@hypit/project/node";
import { isValidRemotePackId } from "../../packs.js";
import { sha256File } from "./zip.js";

/*
 * Which Pack something came from. A download writes it, so that people who build a Pack of their own learn before the
 * upload that they use content of a Pack that not everyone may download. A component keeps it in its folder, also when
 * the folder is copied, renamed or edited. Assets are bare files, so the project lists theirs by content.
 */

export const packOriginFile = "origin.json";
const packOriginFormat = "hypit.origin.v1";

export type PackAssetOrigins = {
  readonly pack: string;
  /** SHA-256 of the assets the Pack brought. */
  readonly assets: ReadonlySet<string>;
};

/** The Pack ID in an origin document, or undefined when it is not one. */
export function parsePackOrigin(text: string): string | undefined {
  try {
    const { format, pack } = (JSON.parse(text) ?? {}) as Readonly<Record<string, unknown>>;
    return format === packOriginFormat && typeof pack === "string" && isValidRemotePackId(pack) ? pack : undefined;
  } catch {
    return undefined;
  }
}

/** The Pack that the assets of a project came from, when the project was made from one. */
export async function readPackAssetOrigins(projectRoot: string): Promise<PackAssetOrigins | undefined> {
  const text = await readFile(join(projectRoot, packOriginFile), "utf8").catch(() => undefined);
  const pack = text === undefined ? undefined : parsePackOrigin(text);
  if (pack === undefined) return undefined;
  const { assets } = JSON.parse(text!) as { readonly assets?: unknown };
  return {
    pack,
    assets: new Set(assets !== null && typeof assets === "object" ? Object.values(assets).filter(hash => typeof hash === "string") : []),
  };
}

/** Marks what a download brought. A component that came from an earlier Pack keeps that origin. */
export async function writePackOrigins(directory: string, pack: string, assets: readonly string[]): Promise<void> {
  const write = (address: string, facts: Readonly<Record<string, unknown>> = {}) =>
    writeFile(address, `${JSON.stringify({ format: packOriginFormat, pack, ...facts }, null, 2)}\n`, "utf8");
  for (const { componentDirReal } of await discoverProjectComponents(join(directory, "components"))) {
    if (componentDirReal === undefined) continue;
    const address = join(componentDirReal, packOriginFile);
    if (!existsSync(address)) await write(address);
  }
  const hashes: Record<string, string> = {};
  for (const path of assets) hashes[path] = await sha256File(join(directory, path));
  await write(join(directory, packOriginFile), { assets: hashes });
}
