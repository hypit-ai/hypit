#!/usr/bin/env node
/*
 * Checks a submitted Pack on the server. HypiHub starts it twice for each submission, each time in a new container
 * without permissions: `inspect` reads the uploaded archive, and `load` runs the components of the Pack. Formats are
 * those of docs/design/community/API.md in the hypihub repository. The process ends with 0 whenever it has a result,
 * also when the Pack is refused. Any other end means that the check has to be repeated.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import type { PackProblem } from "@hypit/project";
import { resolveLocalMediaToolchain } from "@hypit/render-local/media";
import { bundledHypitPacks } from "./packs/bundled.js";
import { classifyPackFile, listPackFiles, packTimelineFile, type PackFile } from "./packs/files.js";
import { errorText, PackProblemList } from "./packs/problems.js";
import { inspectPack, mapLimit, type PackInspection } from "./packs/validate.js";
import { hypitRelease } from "./release.js";

const resultFormat = "hypit.pack-check.v1";
const uploadConcurrency = 16;

type InspectInput = {
  readonly step: "inspect";
  readonly packId: string;
  readonly restricted: boolean;
  readonly source: { readonly url: string; readonly sha256: string; readonly bytes: number };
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
  const media = "refused" in classified || classified.kind === "text" || classified.kind === "code" || classified.kind === "lut" || /\.svg$/iu.test(path)
    ? undefined
    : classifyProjectAssetFile(path)?.mediaType;
  return media ?? "text/plain; charset=utf-8";
}

async function inspect(input: InspectInput, directory: string): Promise<string> {
  const { packId, source, output } = input;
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

  let inspection: PackInspection | undefined;
  let install: { readonly sha256: string; readonly bytes: number } | null = null;
  if (readable) {
    await mkdir(contents, { recursive: true });
    const { files, problems: unreadable } = await listPackFiles(contents, { local: false });
    inspection = await inspectPack({
      directory: contents,
      files,
      packId,
      restricted: input.restricted,
      engineVersion: hypitRelease,
      bundledPacks: bundledHypitPacks(),
      tools: resolveLocalMediaToolchain({
        ...(process.env.HYPIT_FFMPEG_PATH === undefined ? {} : { ffmpegPath: process.env.HYPIT_FFMPEG_PATH }),
        ...(process.env.HYPIT_FFPROBE_PATH === undefined ? {} : { ffprobePath: process.env.HYPIT_FFPROBE_PATH }),
      }),
    });
    problems.addAll(unreadable);
    problems.addAll(inspection.problems.list());
    const listed = await mapLimit(files, uploadConcurrency, async file => {
      await store(`files/${file.path}`, file.address, file.bytes, contentType(file.path));
      return { path: file.path, bytes: file.bytes, sha256: await sha256File(file.address) };
    });
    await storeText("files.json", listed);
    if (inspection.contents.hasComponents) {
      await storeArchive("components.zip", files.filter(({ path }) => (
        path.startsWith("components/") || path.startsWith("assets/") || path === packTimelineFile)));
    } else if (inspection.contents.hasTimeline) {
      // Without components there is no second step. The timeline opens here with those that come with Hypit. The
      // directory is empty, so nothing of the Pack can run.
      const bundledOnly = join(directory, "bundled-only");
      await mkdir(bundledOnly);
      problems.addAll((await loadPackComponents({
        directory: bundledOnly,
        packId,
        assets: [],
        bundledPacks: bundledHypitPacks(),
        timeline: await readFile(join(contents, packTimelineFile), "utf8"),
      })).problems);
    }
    if (problems.list().length === 0) {
      const shown = new Set(inspection.media.filter(entry => entry.use !== "video").map(entry => entry.file));
      const videos = new Set(inspection.media.filter(entry => entry.use === "video" && !shown.has(entry.file)).map(entry => entry.file));
      install = await storeArchive("install.zip", files.filter(file => !videos.has(file.path)));
    }
  }
  const found = problems.list();
  // The result comes last, so whoever finds it also finds everything else.
  await storeText("inspect.json", {
    format: resultFormat,
    step: "inspect",
    ok: found.length === 0,
    engineVersion: hypitRelease,
    problems: found,
    manifest: inspection?.manifest ?? null,
    display: inspection?.display ?? null,
    community: inspection?.community ?? null,
    contents: inspection?.contents ?? null,
    install,
  });
  return found.length === 0 ? "passed" : `refused with ${found.length} problems`;
}

async function load(input: LoadInput, directory: string): Promise<string> {
  const { packId } = input;
  const problems = new PackProblemList();
  const archive = join(directory, "components.zip");
  const contents = join(directory, "pack");
  await downloadFile({ url: input.source.url, target: archive });
  let offerings: readonly { readonly package: string; readonly offering: string; readonly category: string }[] = [];
  if (await extract(archive, contents, problems)) {
    const { files } = await listPackFiles(contents, { local: false });
    const timeline = join(contents, packTimelineFile);
    const loaded = await loadPackComponents({
      directory: contents,
      packId,
      assets: files.filter(file => file.path.startsWith("assets/")).map(file => file.path.slice("assets/".length)),
      bundledPacks: bundledHypitPacks(),
      ...(existsSync(timeline) ? { timeline: await readFile(timeline, "utf8") } : {}),
    });
    problems.addAll(loaded.problems);
    offerings = loaded.offerings.map(({ package: name, offering, category }) => ({ package: name, offering, category }));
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
