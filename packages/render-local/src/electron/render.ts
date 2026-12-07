import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants, existsSync } from "node:fs";
import { access, mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RenderedVisual } from "@hypit/picture-program";
import { htmlPictureMeasurementScript, terminateLocalProcessTree, type HtmlCaptureBackend } from "../index.js";

const execFileAsync = promisify(execFile);
const headlessPreparations = new Map<string, Promise<string>>();

async function hasHeadlessPlistFlag(path: string): Promise<boolean> {
  for (const key of ["LSUIElement", "LSBackgroundOnly"]) {
    const value = await execFileAsync("/usr/bin/plutil", ["-extract", key, "raw", path], { timeout: 5_000 })
      .then(({ stdout }) => stdout.trim(), () => "");
    if (value === "true" || value === "1") return true;
  }
  return false;
}

/**
 * LaunchServices can register a Dock tile before Electron evaluates the worker.
 * Set the activation policy in a private copy of the bundle before launch.
 */
async function resolveMacHeadlessElectron(executable: string): Promise<string> {
  if (process.platform !== "darwin") return executable;
  const resolved = await realpath(executable).catch(() => executable);
  const pending = headlessPreparations.get(resolved);
  if (pending) return pending;
  const preparation = prepareMacHeadlessElectron(executable, resolved)
    .catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      process.emitWarning(`Could not prepare background Electron at ${resolved}. Using the original executable. ${detail}`, {
        code: "HYPIT_ELECTRON_HEADLESS_PREPARATION",
      });
      return executable;
    })
    .finally(() => headlessPreparations.delete(resolved));
  headlessPreparations.set(resolved, preparation);
  return preparation;
}

async function prepareMacHeadlessElectron(executable: string, resolved: string): Promise<string> {
  const macOsDir = dirname(resolved);
  const contentsDir = dirname(macOsDir);
  const appDir = dirname(contentsDir);
  if (basename(macOsDir) !== "MacOS" || basename(contentsDir) !== "Contents" || !appDir.endsWith(".app")) {
    return executable;
  }
  const sourcePlistPath = join(contentsDir, "Info.plist");
  if (await hasHeadlessPlistFlag(sourcePlistPath)) return executable;

  const [plistInfo, binInfo] = await Promise.all([stat(sourcePlistPath), stat(resolved)]);
  const hash = createHash("sha256")
    .update(`${appDir}\0${plistInfo.mtimeMs}\0${plistInfo.size}\0${binInfo.mtimeMs}\0${binInfo.size}`)
    .digest("hex")
    .slice(0, 16);
  const cacheBase = join(homedir(), "Library", "Caches", "Hypit", "electron-headless");
  const targetDir = join(cacheBase, hash);
  const appName = basename(appDir);
  const binName = basename(resolved);
  const targetContents = join(targetDir, appName, "Contents");
  const targetBin = join(targetContents, "MacOS", binName);
  const targetPlist = join(targetContents, "Info.plist");

  if (existsSync(targetBin) && await hasHeadlessPlistFlag(targetPlist)) return targetBin;

  await mkdir(cacheBase, { recursive: true });
  const stagingDir = await mkdtemp(join(cacheBase, `.staging-${hash}-`));
  const stagingApp = join(stagingDir, appName);
  const stagingContents = join(stagingApp, "Contents");
  try {
    try {
      await execFileAsync("/bin/cp", ["-cR", appDir, stagingApp], { timeout: 30_000 });
    } catch {
      await rm(stagingApp, { recursive: true, force: true });
      await execFileAsync("/bin/cp", ["-R", appDir, stagingApp], { timeout: 60_000 });
    }
    const stagingPlist = join(stagingContents, "Info.plist");
    await execFileAsync("/usr/bin/plutil", ["-replace", "LSUIElement", "-bool", "true", stagingPlist], { timeout: 5_000 });
    if (existsSync(join(stagingContents, "_CodeSignature"))) {
      await execFileAsync("/usr/bin/codesign", ["--force", "--sign", "-", stagingApp], { timeout: 30_000 });
    }
    await inspectElectronExecutable(join(stagingContents, "MacOS", binName));
    try {
      await rename(stagingDir, targetDir);
    } catch (error) {
      if (!existsSync(targetBin) || !await hasHeadlessPlistFlag(targetPlist)) throw error;
    }
    return targetBin;
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

function electronEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const environment = { ...process.env, ...extra };
  delete environment.ELECTRON_RUN_AS_NODE;
  delete environment.NODE_OPTIONS;
  return environment;
}

export async function inspectElectronExecutable(path: string): Promise<string> {
  if (!(await stat(path)).isFile()) throw new Error(`Electron executable is not a file: ${path}.`);
  await access(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
  const { stdout } = await promisify(execFile)(path, ["-p", "process.versions.electron"], {
    timeout: 15_000,
    windowsHide: true,
    env: { ...electronEnvironment(), ELECTRON_RUN_AS_NODE: "1" },
  });
  const version = stdout.trim();
  if (!/^\d+\.\d+\.\d+(?:[-+].*)?$/u.test(version)) throw new Error(`Electron returned invalid version ${version}.`);
  if (Number(version.split(".")[0]) < 45) throw new Error(`Electron ${version} does not expose the shared-texture API.`);
  return version;
}

export class ElectronAccelerationError extends Error {
  override readonly name = "ElectronAccelerationError";
}

export function electronHtmlBackend(electronPath: string): HtmlCaptureBackend {
  const executable = electronPath.trim();
  if (executable.length === 0) throw new Error("Electron HTML rendering requires an explicit executable path.");
  return {
    id: "hypit.html.electron",
    mode: "encoded-stream",
    async renderVisual(request, staged, destination, options): Promise<RenderedVisual> {
      if (request.picture.alpha !== "opaque") {
        throw new ElectronAccelerationError("Electron shared-texture delivery requires opaque Picture output.");
      }
      await inspectElectronExecutable(executable);
      const range = request.range ?? { startFrame: 0, endFrameExclusive: request.program.frameCount };
      const config = join(staged.directory, "electron-render.json");
      await writeFile(config, JSON.stringify({
        document: staged.document,
        url: staged.url,
        destination,
        ffmpegPath: options.ffmpegPath,
        width: request.program.canvas.width,
        height: request.program.canvas.height,
        frameRate: request.program.frameRate,
        startFrame: range.startFrame,
        endFrameExclusive: range.endFrameExclusive,
        quality: request.quality,
        sourceFormat: staged.sourceFormat ?? "png",
      }), "utf8");
      const runtime = fileURLToPath(new URL("../../runtime/main.cjs", import.meta.url));
      const launchExecutable = await resolveMacHeadlessElectron(executable);
      const child = spawn(launchExecutable, [runtime, config], {
        detached: process.platform !== "win32",
        env: electronEnvironment({
          HYPIT_ELECTRON_WORKER: runtime,
          HYPIT_ELECTRON_CONFIG: config,
        }),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let diagnostic = "";
      child.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString("utf8"); });
      let progressBuffer = "";
      child.stdout.on("data", (chunk: Buffer) => {
        progressBuffer += chunk.toString("utf8");
        const lines = progressBuffer.split("\n");
        progressBuffer = lines.pop() ?? "";
        for (const line of lines) {
          const match = /^HYPIT_PROGRESS (\d+) (\d+)$/u.exec(line.trim());
          if (match !== null) options.onProgress?.({ completedFrames: Number(match[1]), totalFrames: Number(match[2]) });
        }
      });
      let stopping: Promise<void> | undefined;
      const stop = (): Promise<void> => {
        if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
        stopping ??= child.pid === undefined
          ? Promise.resolve().then(() => { child.kill("SIGKILL"); })
          : terminateLocalProcessTree(child.pid);
        return stopping;
      };
      const abort = () => { void stop(); };
      options.signal?.addEventListener("abort", abort, { once: true });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      }).catch(async (error) => { await stop(); throw error; })
        .finally(() => options.signal?.removeEventListener("abort", abort));
      await (stopping ?? Promise.resolve());
      options.signal?.throwIfAborted();
      if (code === 2) {
        const reason = /^HYPIT_ACCELERATION_UNAVAILABLE (.+)$/mu.exec(diagnostic)?.[1];
        throw new ElectronAccelerationError(reason ?? "Electron shared-texture encoding is unavailable.");
      }
      if (code !== 0) throw new Error(`Electron HTML rendering failed (${code ?? "signal"}): ${diagnostic.trim()}`);
      const information = await stat(destination);
      return {
        resource: { address: destination, mediaType: "video/mp4", size: information.size },
        frameRate: structuredClone(request.program.frameRate),
        frameCount: range.endFrameExclusive - range.startFrame,
        width: request.program.canvas.width,
        height: request.program.canvas.height,
      };
    },
  };
}

export function electronHtmlFrameBackend(electronPath: string): HtmlCaptureBackend {
  const executable = electronPath.trim();
  if (executable.length === 0) throw new Error("Electron HTML frame capture requires an explicit executable path.");
  return {
    id: "hypit.html.electron-frame",
    mode: "frame-buffer",
    async createWorker(request, staged, options) {
      options.signal?.throwIfAborted();
      await inspectElectronExecutable(executable);
      const selection = "frames" in request
        ? request.frames.map((frame) => ({ startFrame: frame, endFrameExclusive: frame + 1 }))
        : [request.range ?? { startFrame: 0, endFrameExclusive: request.program.frameCount }];
      const directory = await mkdtemp(join(tmpdir(), "hypit-electron-capture-"));
      const config = join(directory, "config.json");
      await writeFile(config, JSON.stringify({
        url: staged.url,
        width: request.program.canvas.width,
        height: request.program.canvas.height,
        selection,
        userData: join(directory, "profile"),
      }), "utf8");
      const runtime = fileURLToPath(new URL("../../runtime/capture.cjs", import.meta.url));
      const launchExecutable = await resolveMacHeadlessElectron(executable);
      const child = spawn(launchExecutable, [runtime, config], {
        detached: process.platform !== "win32",
        env: electronEnvironment({
          HYPIT_ELECTRON_WORKER: runtime,
          HYPIT_ELECTRON_CONFIG: config,
        }),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      let diagnostic = "";
      child.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString("utf8"); });

      let nextId = 1;
      const pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
      let stdoutBuffer = "";
      let resolveReady!: () => void;
      let rejectReady!: (error: unknown) => void;
      const readyPromise = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });

      const failAll = (error: Error) => {
        rejectReady(error);
        for (const entry of pending.values()) entry.reject(error);
        pending.clear();
      };

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuffer += chunk.toString("utf8");
        const lines = stdoutBuffer.split("\n");
        stdoutBuffer = lines.pop() ?? "";
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (line === "HYPIT_CAPTURE_READY") {
            resolveReady();
            continue;
          }
          if (line.startsWith("HYPIT_CAPTURE_RESULT ")) {
            const payload = JSON.parse(line.slice("HYPIT_CAPTURE_RESULT ".length)) as {
              id: number;
              result?: unknown;
              error?: string;
            };
            const waiter = pending.get(payload.id);
            if (!waiter) continue;
            pending.delete(payload.id);
            if (payload.error !== undefined) waiter.reject(new Error(payload.error));
            else waiter.resolve(payload.result);
          }
        }
      });

      child.once("error", (error) => failAll(error));
      child.once("exit", (code) => {
        failAll(new Error(`Electron frame capture exited (${code ?? "signal"}): ${diagnostic.trim()}`));
      });

      let closing: Promise<void> | undefined;
      const close = (): Promise<void> => {
        closing ??= (async () => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.stdin.end(`${JSON.stringify({ close: true })}\n`); } catch { /* ignore */ }
            const exited = once(child, "exit");
            if (child.pid !== undefined) await terminateLocalProcessTree(child.pid);
            await exited;
          }
          child.stdout.destroy();
          child.stderr.destroy();
          await rm(directory, { recursive: true, force: true });
        })();
        return closing;
      };

      const abort = () => {
        failAll(options.signal?.reason instanceof Error ? options.signal.reason : new Error("Electron frame capture aborted."));
        void close().catch(() => undefined);
      };
      options.signal?.addEventListener("abort", abort, { once: true });
      const timeout = setTimeout(() => {
        failAll(new Error("Electron frame capture timed out while starting."));
      }, 30_000).unref();

      try {
        if (options.signal?.aborted) abort();
        await readyPromise;
      } catch (error) {
        options.signal?.removeEventListener("abort", abort);
        await close().catch(() => undefined);
        throw error;
      } finally {
        clearTimeout(timeout);
      }

      const send = (request: { frame: number; transparent: boolean } | { measurement: string }
        | { update: import("@hypit/picture-program").HtmlProgramUpdate }): Promise<unknown> => {
        if (child.exitCode !== null || child.signalCode !== null) {
          return Promise.reject(new Error("Electron frame capture worker is closed."));
        }
        const id = nextId++;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          child.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
        });
      };
      return {
        async update(update) {
          const result = await send({ update }) as { revision?: number };
          if (result?.revision !== update.revision) throw new Error("Electron did not acknowledge the installed program.");
        },
        async capture(frame, transparent, signal) {
          signal?.throwIfAborted();
          const id = nextId;
          const pending = send({ frame, transparent });
          const abort = () => { child.stdin.write(`${JSON.stringify({ cancelFrame: id })}\n`); };
          signal?.addEventListener("abort", abort, { once: true });
          let data: unknown;
          try { data = await pending; signal?.throwIfAborted(); }
          finally { signal?.removeEventListener("abort", abort); }
          if (typeof data !== "string") throw new Error("Electron returned no frame image.");
          return Buffer.from(data, "base64");
        },
        measure: elements => send({ measurement: htmlPictureMeasurementScript(elements) }),
        close: () => {
          options.signal?.removeEventListener("abort", abort);
          return close();
        },
      };
    },
  };
}
