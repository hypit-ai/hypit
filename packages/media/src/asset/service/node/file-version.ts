import { stat } from "node:fs/promises";

export type FileVersionStat = {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
};

/**
 * Single authoritative file-version fingerprint serializer shared across Media Probe Cache,
 * Media Proxies, Source Previews, Stage 4 Tier A Remux, Staging, and Project Files.
 */
export function formatFileVersionFromStat(info: FileVersionStat, address?: string): string {
  const fields = [
    String(info.dev),
    String(info.ino),
    String(info.size),
    String(info.mtimeNs),
    String(info.ctimeNs),
  ];
  return address === undefined
    ? JSON.stringify(fields)
    : JSON.stringify([address, ...fields]);
}

/** Read a regular file's nanosecond stat identity token; throws if missing or not a regular file. */
export async function readFileVersion(
  address: string,
  options: { readonly includeAddress?: boolean; readonly requireFile?: boolean } = {},
): Promise<string> {
  const info = await stat(address, { bigint: true });
  if (options.requireFile !== false && !info.isFile()) {
    throw new Error(`File ${address} is not a regular file.`);
  }
  return formatFileVersionFromStat(info, options.includeAddress ? address : undefined);
}

/** Best-effort variant of `readFileVersion` returning `undefined` when the file is inaccessible or not a file. */
export async function tryReadFileVersion(
  address: string,
  options: { readonly includeAddress?: boolean; readonly requireFile?: boolean } = {},
): Promise<string | undefined> {
  try {
    return await readFileVersion(address, options);
  } catch {
    return undefined;
  }
}
