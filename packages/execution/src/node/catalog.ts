import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExecutionFinding } from "../index.js";
import { readCapabilityDescriptor, type CapabilityDescriptor } from "../descriptor.js";

/** Capability Descriptors bundled with this `@hypit/execution` release. */
export const builtInCapabilitiesDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "capabilities");

export type CapabilityCatalog = {
  readonly descriptors: readonly CapabilityDescriptor[];
  /** Descriptor files that could not be read, such as one that needs a newer protocol. */
  readonly findings: readonly ExecutionFinding[];
};

async function descriptorFiles(directory: string): Promise<string[]> {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await descriptorFiles(path));
    else if (entry.isFile() && entry.name.endsWith(".json")) files.push(path);
  }
  return files;
}

/**
 * Read Capability Descriptors from ordered directories, such as the bundled Catalog followed by a user's own
 * descriptors for local models. A model id belongs to the first directory that declares it.
 */
export async function loadCapabilityCatalog(directories: readonly string[]): Promise<CapabilityCatalog> {
  const descriptors = new Map<string, CapabilityDescriptor>();
  const findings: ExecutionFinding[] = [];
  for (const directory of directories.map(item => resolve(item))) {
    for (const file of await descriptorFiles(directory)) {
      const name = relative(directory, file);
      let descriptor: CapabilityDescriptor;
      try { descriptor = readCapabilityDescriptor(JSON.parse(await readFile(file, "utf8"))); }
      catch (error) {
        findings.push({ severity: "warning", code: "capability-unreadable",
          message: `${file}: ${error instanceof Error ? error.message : String(error)}` });
        continue;
      }
      if (`${descriptor.id}.json` !== name.split("\\").join("/")) {
        findings.push({ severity: "warning", code: "capability-misplaced",
          message: `${file} declares ${descriptor.id}; store it as ${descriptor.id}.json.` });
        continue;
      }
      if (descriptors.has(descriptor.id)) {
        findings.push({ severity: "warning", code: "capability-duplicate",
          message: `${file} repeats ${descriptor.id}, which an earlier Catalog directory already declares.` });
        continue;
      }
      descriptors.set(descriptor.id, descriptor);
    }
  }
  return { descriptors: [...descriptors.values()], findings };
}
