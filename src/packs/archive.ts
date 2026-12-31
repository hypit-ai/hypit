import { copyFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { packManifestFile, type PackValidation } from "@hypit/application";
import { extractZipSafely, packArchiveLimits, sha256File, writePackArchive } from "@hypit/application/node";
import { HypitError } from "@hypit/project";
import type { LocalMediaToolchain } from "@hypit/render-local/media";
import { dehydratePack } from "./builtin.js";
import { loadDirectoryComponents } from "./components.js";
import { isPortablePackPath, listPackFiles } from "./files.js";
import { errorText } from "./problems.js";
import { addLoadedComponents, inspectPack } from "./validate.js";

export type Archive = { address: string; bytes: number; sha256: string };

type ArchiveValidation = Omit<PackValidation, "warnings">;

/** Inspect the actual upload in a private temporary directory. Only a local folder gets workspace exclusions. */
export async function prepareArchive(
  source: string, temporary: string, tools: LocalMediaToolchain, signal: AbortSignal, expectedSha256?: string,
): Promise<ArchiveValidation & { archive?: Archive }> {
  const address = join(temporary, "pack.zip");
  const directory = join(temporary, "contents");
  const fail = (message: string, file = ""): ArchiveValidation => ({
    problems: [{ file, path: "", message }], contents: null, paths: [], assetCount: 0,
  });
  const limits = packArchiveLimits;
  let archive: Archive;
  try {
    signal.throwIfAborted();
    const info = await lstat(source);
    if (info.isDirectory()) {
      const { files: selected, problems } = await listPackFiles(source, { local: true, workspaceRoot: true });
      if (problems.length) return { problems, contents: null, paths: [], assetCount: 0 };
      if (!selected.some(file => file.path === packManifestFile)) return fail("Missing at the root of the selected directory.", packManifestFile);
      const invalid = selected.find(file => !isPortablePackPath(file.path));
      if (invalid) return fail("Choose a portable file name.", invalid.path);
      const files = await dehydratePack(source, selected);
      signal.throwIfAborted();
      const total = files.reduce((sum, file) => sum + file.bytes, 0);
      if (total > limits.bytes || files.length > limits.files) {
        return fail(`Selected ${files.length} files (${total} bytes). Limit: ${limits.files} files and ${limits.bytes} bytes. Copy a subset to a separate folder.`);
      }
      archive = { address, ...await writePackArchive(address, files, { signal }) };
    } else {
      if (!info.isFile()) return fail("Choose a regular ZIP file or directory.");
      if (info.size > limits.archiveBytes) return fail(`ZIP exceeds ${limits.archiveBytes} bytes.`);
      await copyFile(source, address);
      archive = { address, bytes: (await lstat(address)).size, sha256: await sha256File(address) };
    }
    if (archive.bytes > limits.archiveBytes) return fail(`ZIP exceeds ${limits.archiveBytes} bytes.`);
  } catch (error) {
    signal.throwIfAborted();
    return fail(errorText(error));
  }
  // Reject a changed snapshot before extracting it or loading component code.
  if (expectedSha256 !== undefined && archive.sha256 !== expectedSha256) {
    throw new HypitError("conflict", "pack-source-changed", "The source changed. Check the files again before submitting.");
  }
  try {
    await extractZipSafely(address, directory);
  } catch (error) {
    signal.throwIfAborted();
    return fail(errorText(error));
  }
  signal.throwIfAborted();
  const { files, problems } = await listPackFiles(directory, { local: false });
  const inspection = await inspectPack({ directory, files, tools, signal });
  inspection.problems.addAll(problems);
  signal.throwIfAborted();
  const contents = inspection.problems.list().length
    ? inspection.contents : addLoadedComponents(inspection, await loadDirectoryComponents(directory, files));
  const { fingerprints: _private, ...shown } = contents;
  return {
    archive, sha256: archive.sha256, ...(inspection.packId === undefined ? {} : { packId: inspection.packId }),
    contents: shown, assetCount: inspection.assetCount, paths: files.map(file => file.path), problems: inspection.problems.list(),
  };
}
