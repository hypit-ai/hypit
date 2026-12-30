import { lstat, readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import type { PackProblem } from "@hypit/application";
import { packOriginFile } from "@hypit/application/node";
import { classifyProjectAssetFile } from "@hypit/media";
import { componentCodeExtensions } from "@hypit/project/node";
import type { PackMediaKind } from "./media.js";

export const packTimelineFile = "timeline.svml";
export const packCanvasFile = "canvas.json";
export const packSkillFile = "SKILL.md";
export const packDocumentFiles = { manifest: "pack.json", display: "display.json", community: "community.json" } as const;

export type PackFile = {
  /** Path in the Pack, with `/` between the names. */
  readonly path: string;
  readonly address: string;
  readonly bytes: number;
};

/** Left behind by systems and tools. On the author's computer they are not part of the Pack. */
const localOnlyNames = new Set(["node_modules", "__pycache__", "Thumbs.db", "desktop.ini"]);

export function isLocalOnlyName(name: string): boolean {
  return name.startsWith(".") || localOnlyNames.has(name);
}

/**
 * Every file of a Pack directory in a fixed order. `local` leaves out what belongs to the computer instead of the
 * Pack, such as `.DS_Store`. Links are not followed.
 */
export async function listPackFiles(directory: string, options: { readonly local: boolean }): Promise<{
  readonly files: readonly PackFile[];
  readonly problems: readonly PackProblem[];
}> {
  const files: PackFile[] = [];
  const problems: PackProblem[] = [];
  const walk = async (folder: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (options.local && isLocalOnlyName(entry.name)) continue;
      const path = `${prefix}${entry.name}`;
      const address = join(folder, entry.name);
      if (entry.isDirectory()) await walk(address, `${path}/`);
      else if (entry.isFile()) files.push({ path, address, bytes: (await lstat(address)).size });
      else problems.push({ file: path, path: "", message: "Only regular files are allowed. Replace the link with the file itself." });
    }
  };
  await walk(directory, "");
  return { files: files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), problems };
}

/** Longest path the community stores, in bytes. */
const maxPathBytes = 900;

/** Whether a path means the same file on every system and in an address. */
export function isPortablePackPath(path: string): boolean {
  return Buffer.byteLength(path) <= maxPathBytes && path === path.normalize("NFC") && !/[<>:"|?*#%\\\u0000-\u001f\u007f-\u009f]/u.test(path)
    && path.split("/").every(name => !/^\s|[. ]$/u.test(name) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(name));
}

export type PackFileKind = "text" | "code" | "font" | "lut" | PackMediaKind;

export function isPackMediaKind(kind: string | undefined): kind is PackMediaKind {
  return kind === "image" || kind === "video" || kind === "audio";
}

const attachedText = /(?:\.(?:txt|md|json)|(?:^|\/|-)LICENSE)$/u;
/** Files that Hypit writes itself into a project. */
const reservedRootFiles = new Set(["hypit.project.json", "comments.json", packOriginFile]);

/** Formats of the picture and the short video of an Offering, which lie beside its JSON file. */
export const offeringCoverExtensions = { poster: [".webp", ".png", ".jpg", ".jpeg"], motion: [".mp4", ".webm"] } as const;
const offeringCover = /^components\/(?:[^/]+\/)+offerings\/[^/]+$/u;

/** Which cover of an Offering a file is, decided by its place and its format. */
export function offeringCoverKind(path: string): "poster" | "motion" | undefined {
  const extension = extname(path).toLowerCase();
  if (!offeringCover.test(path)) return undefined;
  if ((offeringCoverExtensions.poster as readonly string[]).includes(extension)) return "poster";
  return (offeringCoverExtensions.motion as readonly string[]).includes(extension) ? "motion" : undefined;
}

function assetKind(path: string): PackFileKind | undefined {
  const kind = classifyProjectAssetFile(path)?.kind;
  return kind === "font" || kind === "lut" || isPackMediaKind(kind) ? kind : undefined;
}

/** What a file is, decided by where it stands and its name, or why a Pack may not have it. */
export function classifyPackFile(path: string): { readonly kind: PackFileKind } | { readonly refused: string } {
  const segments = path.split("/");
  if (segments.some(isLocalOnlyName)) return { refused: "Hidden files and files of the system or of tools are not allowed." };
  const [folder] = segments;
  if (segments.length === 1) {
    if (reservedRootFiles.has(path)) return { refused: "Hypit writes this file itself. Remove it." };
    if (path === packTimelineFile || /\.(?:md|txt|srt|json)$/u.test(path)) return { kind: "text" };
    return { refused: "This file is not allowed here. Beside the documents of the Pack only .md, .txt, .srt and .json files are." };
  }
  switch (folder) {
    case "media": {
      const kind = assetKind(path);
      return isPackMediaKind(kind) ? { kind } : { refused: "Only images, videos and audio are allowed in media/." };
    }
    case "assets": {
      if (attachedText.test(path)) return { kind: "text" };
      const kind = assetKind(path);
      return kind === undefined
        ? { refused: "Only images, videos, audio, fonts, .cube files and .txt, .md, .json or LICENSE files are allowed in assets/." }
        : { kind };
    }
    case "components": {
      if (attachedText.test(path)) return { kind: "text" };
      const cover = offeringCoverKind(path);
      if (cover !== undefined) return { kind: cover === "poster" ? "image" : "video" };
      return componentCodeExtensions.has(extname(path))
        ? { kind: "code" }
        : { refused: "Only source code and .txt, .md, .json or LICENSE files are allowed in components/, and WebP, PNG, JPG, MP4 or WebM files beside an Offering. Move other media to assets/." };
    }
    case "scripts":
    case "agents":
    case "references": {
      if (componentCodeExtensions.has(extname(path))) return { kind: "text" };
      return { kind: assetKind(path) ?? "text" };
    }
    default:
      return { refused: `The folder ${folder}/ is not part of a Pack. Use assets/, components/, scripts/, agents/, references/ or media/.` };
  }
}
