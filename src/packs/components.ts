import { readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { packOriginFile, parsePackOrigin } from "@hypit/application/node";
import { isUnchangedBuiltin } from "@hypit/nle/pack/node";
import { componentCodeExtensions, discoverProjectComponents, type DiscoveredProjectComponent } from "@hypit/project/node";
import { listPackFiles } from "./files.js";

/** The files of one component as they are on disk. */
export type SourceComponent = {
  /** Path below `components/`, by which a timeline names it. */
  readonly name: string;
  /** The folder, or the file of a component that is a single file. */
  readonly address: string;
  readonly isFolder: boolean;
  /** Relative to the folder. A single file has its own name here. */
  readonly files: readonly { readonly path: string; readonly address: string }[];
  /** The Pack it was downloaded with. */
  readonly origin: string | undefined;
};

/** The components in a directory that a Pack takes along: those that do not come with Hypit or that somebody changed. */
export async function findOwnComponents(directory: string): Promise<readonly DiscoveredProjectComponent[]> {
  const found = await discoverProjectComponents(join(directory, "components"));
  const unchanged = await Promise.all(found.map(isUnchangedBuiltin));
  return found.filter((_, index) => !unchanged[index]);
}

export async function readSourceComponent(component: DiscoveredProjectComponent): Promise<SourceComponent> {
  const { componentName: name, sourcePath: address } = component;
  const isFolder = component.sourceKind === "directory";
  const files = isFolder ? (await listPackFiles(address, { local: true })).files : [{ path: basename(address), address }];
  const origin = isFolder ? await readFile(join(address, packOriginFile), "utf8").catch(() => undefined) : undefined;
  return { name, address, isFolder, files, origin: origin === undefined ? undefined : parsePackOrigin(origin) };
}

export function isComponentCode(path: string): boolean {
  return componentCodeExtensions.has(extname(path));
}
