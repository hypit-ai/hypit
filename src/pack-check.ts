#!/usr/bin/env node
/*
 * Checks a submitted Pack on the server. HypiHub runs each step in a new container
 * without permissions: `inspect` reads the uploaded pure Pack archive plus external `listingMedia`, and `load` runs
 * components only after inspection passes. Formats are those of docs/design/community/API.md in the hypihub repository.
 * The process ends with 0 whenever it has a result, also when the Pack is refused. Any other end means that the check
 * has to be repeated.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { PackOffering, PackProblem } from "@hypit/application";
import {
  downloadFile,
  extractZipSafely,
  sha256File,
  TransferMismatchError,
  uploadFile,
  writePackArchive,
} from "@hypit/application/node";
import { classifyProjectAssetFile } from "@hypit/media";
import { loadPackComponents } from "@hypit/nle/pack/node";
import { projectTimelineFile } from "@hypit/project";
import { resolveLocalMediaToolchain, type LocalMediaToolchain } from "@hypit/render-local/media";
import { communityContents } from "./packs/community.js";
import { checkListingMediaFile, checkOfferingText, type ListingMediaUse } from "./packs/documents.js";
import { classifyPackFile, isPackTextFile, listPackFiles, type PackFile } from "./packs/files.js";
import { makeCardImage } from "./packs/media.js";
import { errorText, PackProblemList } from "./packs/problems.js";
import { inspectPack, mapLimit } from "./packs/validate.js";
import { hypitRelease } from "./release.js";

const resultFormat = "hypit.pack-check.v1";
const uploadConcurrency = 16;

type CheckListingMedia = {
  readonly path: string;
  readonly use: ListingMediaUse;
  readonly field: string;
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
};

type InspectInput = {
  readonly step: "inspect";
  readonly packId: string;
  readonly source: { readonly url: string; readonly sha256: string; readonly bytes: number };
  readonly listingMedia?: readonly CheckListingMedia[];
  /** Address and fields of a form that stores files whose names start with `prefix`. */
  readonly output: { readonly url: string; readonly fields: Readonly<Record<string, string>>; readonly prefix: string };
};

type LoadInput = {
  readonly step: "load";
  readonly packId: string;
  readonly source: { readonly url: string };
  readonly output: { readonly url: string; readonly headers: Readonly<Record<string, string>> };
};

/** Failures of this computer. Anything else that goes wrong while an archive is read is a fault of the archive. */
const systemFailures = new Set(["ENOSPC", "EDQUOT", "EIO", "EMFILE", "ENFILE", "ENOMEM", "EROFS"]);

async function extract(archive: string, directory: string, problems: PackProblemList): Promise<boolean> {
  try {
    await extractZipSafely(archive, directory);
    return true;
  } catch (error) {
    const { code } = error as { readonly code?: unknown };
    if (systemFailures.has(String(code))) throw error;
    problems.add("", "", code === "ENAMETOOLONG" ? "The archive contains a path that is too long." : errorText(error));
    return false;
  } finally {
    await rm(archive, { force: true });
  }
}

/** Text is never served as a type that a browser would run. */
function contentType(path: string): string {
  const classified = classifyPackFile(path);
  const media = "refused" in classified || classified.kind === "lut" || isPackTextFile(path, classified.kind)
    ? undefined
    : classifyProjectAssetFile(path)?.mediaType;
  return media ?? "text/plain; charset=utf-8";
}

async function verifyListingMedia(
  items: readonly CheckListingMedia[],
  directory: string,
  tools: LocalMediaToolchain,
  problems: PackProblemList,
  thumbnail: string,
  hasThumbnail: boolean,
): Promise<boolean> {
  for (const [index, item] of items.entries()) {
    const ext = extname(item.path).toLowerCase();
    const target = join(directory, `listing-media-${index}${ext}`);
    try {
      await downloadFile({ url: item.url, target, bytes: item.bytes, sha256: item.sha256 });
      problems.addAll(await checkListingMediaFile({
        file: item.path,
        use: item.use,
        field: item.field,
        address: target,
        bytes: item.bytes,
        tools,
      }));
      if (!hasThumbnail && (item.use === "cover-poster" || item.use === "video" || item.use === "cover-preview")) {
        hasThumbnail = await makeCardImage(target, thumbnail, tools);
      }
    } catch (error) {
      if (!(error instanceof TransferMismatchError)) throw error;
      problems.add("listing", item.field, `The uploaded file was damaged. ${error.message} Submit the Pack again.`);
    } finally {
      await rm(target, { force: true });
    }
  }
  return hasThumbnail;
}

async function inspect(input: InspectInput, directory: string): Promise<string> {
  const { packId, source, output } = input;
  const tools = resolveLocalMediaToolchain({
    ...(process.env.HYPIT_FFMPEG_PATH === undefined ? {} : { ffmpegPath: process.env.HYPIT_FFMPEG_PATH }),
    ...(process.env.HYPIT_FFPROBE_PATH === undefined ? {} : { ffprobePath: process.env.HYPIT_FFPROBE_PATH }),
  });
  const store = async (path: string, address: string, bytes: number, type: string) => {
    await uploadFile({
      url: output.url, address, bytes, form: [...Object.entries(output.fields), ["key", `${output.prefix}${path}`], ["Content-Type", type]],
    });
  };
  const storeText = async (path: string, value: unknown) => {
    const text = JSON.stringify(value);
    const address = join(directory, path);
    await writeFile(address, text, "utf8");
    await store(path, address, Buffer.byteLength(text), "application/json");
  };
  const storeArchive = async (path: string, files: readonly PackFile[]) => {
    const address = join(directory, path);
    const written = await writePackArchive(address, files);
    await store(path, address, written.bytes, "application/zip");
    // The files of a container take up its memory.
    await rm(address);
    return written;
  };

  const problems = new PackProblemList();
  const archive = join(directory, "upload.zip");
  const contents = join(directory, "pack");
  let readable = true;
  try {
    await downloadFile({ url: source.url, target: archive, bytes: source.bytes, sha256: source.sha256 });
  } catch (error) {
    if (!(error instanceof TransferMismatchError)) throw error;
    problems.add("", "", `The upload was damaged. ${error.message} Submit the Pack again.`);
    readable = false;
  }
  readable &&= await extract(archive, contents, problems);

  let manifest: unknown = null;
  let facts: Awaited<ReturnType<typeof communityContents>> | null = null;
  let componentFiles: readonly PackFile[] = [];
  let poster: PackFile | undefined;
  if (readable) {
    await mkdir(contents, { recursive: true });
    const { files, problems: unreadable } = await listPackFiles(contents, { local: false });
    const inspection = await inspectPack({
      directory: contents,
      files,
      packId,
      tools,
    });
    problems.addAll(unreadable);
    problems.addAll(inspection.problems.list());
    const listed = await mapLimit(files, uploadConcurrency, async file => {
      await store(`files/${file.path}`, file.address, file.bytes, contentType(file.path));
      return { path: file.path, bytes: file.bytes, sha256: await sha256File(file.address) };
    });
    await storeText("files.json", listed);
    manifest = inspection.manifest;
    facts = await communityContents(inspection, files, listed, tools);
    const valid = !problems.list().length;
    if (valid && inspection.contents.hasComponents) {
      const selected = inspection.covers.find(cover => cover.use === "poster");
      poster = files.find(file => file.path === selected?.file);
      componentFiles = files.filter(({ path }) =>
        path.startsWith("components/") || path === projectTimelineFile);
    } else if (valid && inspection.contents.hasTimeline) {
      // Without components there is no second step. The timeline opens here with those that come with Hypit. The
      // directory is empty, so nothing of the Pack can run.
      const builtinOnly = join(directory, "builtin-only");
      await mkdir(builtinOnly);
      problems.addAll((await loadPackComponents({
        directory: builtinOnly,
        timeline: await readFile(join(contents, projectTimelineFile), "utf8"),
      })).problems);
    }
  }
  const thumbnail = join(directory, "card.webp");
  const media = input.listingMedia ?? [];
  // Only a confirmed Offering poster may be shown. The worker checks the path
  // against the load step before publishing this derived file.
  let posterSource: string | undefined;
  let hasThumbnail = false;
  if (poster && !media.some(item => item.use === "cover-poster") && await makeCardImage(poster.address, thumbnail, tools)) {
    posterSource = poster.path;
    hasThumbnail = true;
  }
  hasThumbnail = await verifyListingMedia(media, directory, tools, problems, thumbnail, hasThumbnail);
  const found = problems.list();
  if (!found.length && componentFiles.length) await storeArchive("components.zip", componentFiles);
  if (hasThumbnail && found.length === 0) {
    await store("listing/card.webp", thumbnail, (await stat(thumbnail)).size, "image/webp");
  }
  // The result comes last, so whoever finds it also finds everything else.
  await storeText("inspect.json", {
    format: resultFormat,
    step: "inspect",
    ok: found.length === 0,
    engineVersion: hypitRelease,
    problems: found,
    thumbnail: hasThumbnail && found.length === 0,
    posterSource,
    manifest,
    contents: facts,
  });
  return found.length === 0 ? "passed" : `refused with ${found.length} problems`;
}

async function load(input: LoadInput, directory: string): Promise<string> {
  const problems = new PackProblemList();
  const archive = join(directory, "components.zip");
  const contents = join(directory, "pack");
  await downloadFile({ url: input.source.url, target: archive });
  let offerings: readonly PackOffering[] = [];
  if (await extract(archive, contents, problems)) {
    const { files } = await listPackFiles(contents, { local: false });
    const timeline = files.find(file => file.path === projectTimelineFile);
    const loaded = await loadPackComponents({
      directory: contents,
      ...(timeline && { timeline: await readFile(timeline.address, "utf8") }),
    });
    problems.addAll(loaded.problems);
    // The component itself may supply the default title and its translations.
    for (const offering of loaded.offerings) {
      checkOfferingText(offering, (field, message) =>
        problems.add(`components/${offering.component}`, `${offering.offering}.${field}`, message));
    }
    if (!problems.list().length) offerings = loaded.offerings;
  }
  const found: readonly PackProblem[] = problems.list();
  const result = JSON.stringify({ format: resultFormat, step: "load", ok: found.length === 0, problems: found, offerings });
  const address = join(directory, "load.json");
  await writeFile(address, result, "utf8");
  await uploadFile({
    url: input.output.url, address, bytes: Buffer.byteLength(result), headers: { "content-type": "application/json", ...input.output.headers },
  });
  return found.length === 0 ? `loaded ${offerings.length} Offerings` : `refused with ${found.length} problems`;
}

function readInput(): InspectInput | LoadInput {
  const text = process.env.HYPIT_CHECK_INPUT;
  if (text === undefined) throw new Error("HYPIT_CHECK_INPUT is missing.");
  const input = JSON.parse(text) as InspectInput | LoadInput;
  if (input.step !== "inspect" && input.step !== "load") throw new Error("HYPIT_CHECK_INPUT names no step.");
  return input;
}

async function main(): Promise<void> {
  const input = readInput();
  // The components run in this process later. They can still read the environment that Linux keeps of its start, so
  // the addresses in it are limited to what the step may store.
  delete process.env.HYPIT_CHECK_INPUT;
  const directory = await realpath(await mkdtemp(join(tmpdir(), "hypit-pack-check-")));
  try {
    const outcome = await (input.step === "inspect" ? inspect(input, directory) : load(input, directory));
    console.log(`${input.step} ${input.packId}: ${outcome}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), error => {
  console.error(error);
  process.exit(1);
});
