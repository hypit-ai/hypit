import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { listPackComponentFiles } from "@hypit/application/node";
import { componentCodeExtensions } from "@hypit/project/node";
import { isLocalOnlyName } from "./files.js";
import { findMentions } from "./references.js";
import { decodePackText } from "./text.js";

/** The files of one component as they are on disk. */
export type SourceComponent = {
  readonly package: string;
  /** The folder, or the file of a component that is a single file. */
  readonly address: string;
  readonly isFolder: boolean;
  /** Relative to the folder. A single file has its own name here. */
  readonly files: readonly { readonly path: string; readonly address: string; readonly text: string | undefined }[];
};

const textExtensions = new Set([...componentCodeExtensions, ".json", ".md", ".txt"]);

export async function readSourceComponent(packageName: string, path: string): Promise<SourceComponent> {
  const address = await realpath(path);
  const isFolder = (await stat(address)).isDirectory();
  const paths = isFolder
    ? (await listPackComponentFiles(address)).filter(file => !file.split("/").some(isLocalOnlyName))
    : [basename(address)];
  const files = await Promise.all(paths.map(async file => {
    const fileAddress = isFolder ? join(address, file) : address;
    const text = textExtensions.has(extname(file)) || basename(file) === "LICENSE" ? decodePackText(await readFile(fileAddress)) : undefined;
    return { path: file, address: fileAddress, text };
  }));
  return { package: packageName, address, isFolder, files };
}

/** Other components that the code of a component names. A README that mentions one does not use it. */
export function componentUses(component: SourceComponent, names: Iterable<string>): ReadonlySet<string> {
  const known = [...names].filter(name => name !== component.package);
  return new Set(component.files.flatMap(({ path, text }) => (
    text !== undefined && (componentCodeExtensions.has(extname(path)) || extname(path) === ".json") ? [...findMentions(text, known)] : []
  )));
}
