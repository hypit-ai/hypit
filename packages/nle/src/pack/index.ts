import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { copyPackComponentIntoProject, findNamedPackComponents, scanPackComponents, type BundledPackSpec } from "@hypit/application/node";
import { packComponentPackageName } from "@hypit/project";
import type { LoadedPackComponents, StagedPackComponents } from "./load.js";

export { packageOfferingTitle, type LoadedPackComponents, type PackComponentOffering } from "./load.js";

const loadTimeoutMs = 180_000;
const loadMemoryMb = 1_024;

/** What a compiler needs. The Worker runs code from the Pack, so nothing else of this process reaches it. */
function workerEnvironment(): NodeJS.ProcessEnv {
  const names = ["PATH", "PATHEXT", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR", "ESBUILD_BINARY_PATH"];
  return Object.fromEntries(names.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
}

function runLoadWorker(staged: StagedPackComponents): Promise<LoadedPackComponents> {
  const failed = (message: string): LoadedPackComponents => ({ offerings: [], defaultAssets: {}, problems: [{ file: "components/", path: "", message }] });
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

/**
 * Compiles and loads the components in `components/` of a Pack, lists their Offerings and finds out whether the
 * timeline opens with them. This runs the code of the Pack. It happens in a Worker with its own memory, which is
 * stopped when the code ends the process or does not return.
 */
export async function loadPackComponents(input: {
  readonly directory: string;
  readonly packId: string;
  readonly assets: readonly string[];
  /** The timeline of the Pack as text. */
  readonly timeline?: string;
  /** The Packs that come with Hypit. Components may show Offerings of theirs. */
  readonly bundledPacks: readonly BundledPackSpec[];
}): Promise<LoadedPackComponents> {
  const components = await scanPackComponents(input.packId, input.directory);
  if (components.length === 0 && input.timeline === undefined) return { offerings: [], defaultAssets: {}, problems: [] };
  const root = await realpath(await mkdtemp(join(tmpdir(), "hypit-pack-load-")));
  try {
    for (const component of components) {
      await copyPackComponentIntoProject({
        projectRoot: root, packId: input.packId, slug: component.slug, sourcePath: join(input.directory, component.path),
      });
    }
    const bundled = new Map(input.bundledPacks.flatMap(({ manifest: { id: packId }, packages }) => packages.map(({ slug, directory }) => (
      [packComponentPackageName(packId, slug), { packId, slug, sourcePath: directory }] as const))));
    const used = new Set([...bundled.keys()].filter(name => input.timeline?.includes(name)));
    for (const { path } of components) {
      for (const name of await findNamedPackComponents(join(input.directory, path), [...bundled.keys()])) used.add(name);
    }
    for (const name of used) await copyPackComponentIntoProject({ projectRoot: root, ...bundled.get(name)! });
    return await runLoadWorker({
      root,
      packId: input.packId,
      assets: input.assets,
      bundledPackIds: input.bundledPacks.map(pack => pack.manifest.id),
      ...(input.timeline === undefined ? {} : { timeline: input.timeline }),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
