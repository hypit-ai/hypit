import { existsSync } from "node:fs";
import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { discoverProjectComponents } from "@hypit/project/node";
import { collectNleProjectComponents, readNleProject } from "../index.js";
import { builtinComponents, isUnchangedBuiltin } from "./builtin.js";
import type { LoadedPackComponents, StagedPackComponents } from "./load.js";

export { builtinComponents, builtinFolders, isUnchangedBuiltin } from "./builtin.js";
export { componentAssets, componentOfferingTitle, type LoadedPackComponents } from "./load.js";

const loadTimeoutMs = 180_000;
const loadMemoryMb = 1_024;

/** What a compiler needs. The Worker runs code from the Pack, so nothing else of this process reaches it. */
function workerEnvironment(): NodeJS.ProcessEnv {
  const names = ["PATH", "PATHEXT", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR", "ESBUILD_BINARY_PATH"];
  return Object.fromEntries(names.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
}

function runLoadWorker(staged: StagedPackComponents): Promise<LoadedPackComponents> {
  const failed = (message: string): LoadedPackComponents => ({ offerings: [], assets: {}, problems: [{ file: "components/", path: "", message }] });
  return new Promise(resolve => {
    const worker = new Worker(new URL("./load-worker.js", import.meta.url), {
      workerData: staged,
      env: workerEnvironment(),
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: loadMemoryMb },
      stdout: true,
      stderr: true,
    });
    // What the code prints is of no use here. Unread, it would pile up in memory.
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    const finish = (result: LoadedPackComponents) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const settle = () => resolve(result);
      void worker.terminate().then(settle, settle);
    };
    const timer = setTimeout(
      () => finish(failed(`The components did not finish loading within ${loadTimeoutMs / 1000} seconds.`)),
      loadTimeoutMs,
    );
    worker.once("message", (loaded: LoadedPackComponents) => finish(loaded));
    worker.once("error", error => finish(failed(`The components could not be loaded: ${error.message}`)));
    worker.once("exit", () => finish(failed("The components ended the process while they were loading.")));
  });
}

/** Components that a timeline uses. Nothing when it cannot be read, which is reported elsewhere. */
function usedComponents(timeline: string | undefined): readonly string[] {
  try {
    return timeline === undefined ? [] : collectNleProjectComponents(readNleProject(timeline));
  } catch {
    return [];
  }
}

/**
 * Compiles and loads the components in `components/` of a Pack, lists their Offerings and finds out whether the
 * timeline opens with them. This runs the code of the Pack. It happens in a Worker with its own memory, which is
 * stopped when the code ends the process or does not return.
 */
export async function loadPackComponents(input: {
  readonly directory: string;
  /** Paths of the files in `assets/`, relative to the Pack. */
  readonly files: readonly string[];
  /** The timeline of the Pack as text. */
  readonly timeline?: string;
}): Promise<LoadedPackComponents> {
  const source = join(input.directory, "components");
  const own: string[] = [];
  for (const component of await discoverProjectComponents(source)) {
    if (!await isUnchangedBuiltin(component)) own.push(component.componentName);
  }
  if (own.length === 0 && input.timeline === undefined) return { offerings: [], assets: {}, problems: [] };
  const root = await realpath(await mkdtemp(join(tmpdir(), "hypit-pack-load-")));
  try {
    if (existsSync(source)) await cp(source, join(root, "components"), { recursive: true });
    // A new project has the components that come with Hypit. Only those that the timeline uses matter here.
    const shipped = await builtinComponents();
    for (const name of usedComponents(input.timeline)) {
      const component = shipped.get(name);
      const target = join(root, "components", name);
      if (component !== undefined && !existsSync(target)) await cp(component.sourcePath, target, { recursive: true });
    }
    return await runLoadWorker({ root, own, files: input.files, ...(input.timeline === undefined ? {} : { timeline: input.timeline }) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
