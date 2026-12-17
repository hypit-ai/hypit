import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { chromiumGpuLaunchArgs, type GpuRendererInfo } from "../hardware.js";
import { terminateLocalProcessTree } from "../index.js";

type PendingCall = { readonly resolve: (value: unknown) => void; readonly reject: (reason: unknown) => void };
let nextCdpMessageId = 1;
type ProtocolMessage = {
  readonly id?: number;
  readonly method?: string;
  readonly params?: { readonly type?: string; readonly args?: readonly { readonly value?: unknown; readonly description?: string }[] };
  readonly result?: unknown;
  readonly error?: { readonly message?: string };
  readonly sessionId?: string;
};

type CdpTransport = {
  readonly isOpen: boolean;
  send(data: string): void;
  onMessage(listener: (data: string) => void): () => void;
  onClose(listener: () => void): () => void;
  close(): void;
};

const GRACEFUL_PIPE_EXIT_MS = 1_500;
const WORKER_GRACEFUL_DISPOSE_TIMEOUT_MS = 2_000;
const STDERR_DIAGNOSTIC_LIMIT = 4_096;

/**
 * NUL-delimited CDP transport over Chromium's native `--remote-debugging-pipe` (fd 3 write / fd 4 read).
 *
 * When the parent Node process exits for any reason — including `SIGKILL` on POSIX or
 * `TerminateProcess` / crash on Windows — the OS kernel closes fd 3 immediately and Chromium's
 * `DevToolsPipeHandler` receives EOF / `ERROR_BROKEN_PIPE`, tearing down the browser and all
 * GPU/Renderer/Utility/Crashpad child processes automatically without an extra watchdog process.
 */
function createPipeCdpTransport(pipeWrite: Writable, pipeRead: Readable): CdpTransport {
  const messageListeners = new Set<(data: string) => void>();
  const closeListeners = new Set<() => void>();
  let pendingBuffers: Buffer[] = [];
  let closed = false;

  const markClosed = () => {
    if (closed) return;
    closed = true;
    pendingBuffers = [];
    pipeRead.off("data", onData);
    pipeRead.off("close", markClosed);
    pipeRead.off("end", markClosed);
    pipeRead.off("error", markClosed);
    pipeWrite.off("close", markClosed);
    pipeWrite.off("error", markClosed);
    for (const listener of [...closeListeners]) {
      listener();
    }
    closeListeners.clear();
    messageListeners.clear();
  };

  // Split raw Buffers on 0x00 before UTF-8 decoding so multi-byte characters split across OS pipe chunks stay intact.
  const onData = (chunk: Buffer | string) => {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let start = 0;
    let end = buffer.indexOf(0, start);
    while (end !== -1) {
      const message = pendingBuffers.length === 0
        ? buffer.toString("utf8", start, end)
        : Buffer.concat([...pendingBuffers, buffer.subarray(start, end)]).toString("utf8");
      pendingBuffers = [];
      for (const listener of [...messageListeners]) {
        listener(message);
      }
      start = end + 1;
      end = buffer.indexOf(0, start);
    }
    if (start < buffer.length) {
      pendingBuffers.push(start === 0 ? buffer : buffer.subarray(start));
    }
  };

  pipeRead.on("data", onData);
  pipeRead.once("close", markClosed);
  pipeRead.once("end", markClosed);
  pipeRead.on("error", markClosed);
  pipeWrite.once("close", markClosed);
  pipeWrite.on("error", markClosed);

  return {
    get isOpen(): boolean {
      return !closed && !pipeWrite.destroyed && !pipeWrite.writableEnded;
    },
    send(data: string): void {
      if (closed || pipeWrite.destroyed || pipeWrite.writableEnded) {
        throw new Error("Chromium DevTools connection closed.");
      }
      pipeWrite.write(`${data}\0`, "utf8");
    },
    onMessage(listener: (data: string) => void): () => void {
      if (closed) return () => undefined;
      messageListeners.add(listener);
      return () => { messageListeners.delete(listener); };
    },
    onClose(listener: () => void): () => void {
      if (closed) {
        listener();
        return () => undefined;
      }
      closeListeners.add(listener);
      return () => { closeListeners.delete(listener); };
    },
    close(): void {
      if (closed) return;
      markClosed();
      try { pipeWrite.end(); } catch { /* ignore */ }
      try { pipeRead.destroy(); } catch { /* ignore */ }
    },
  };
}

function destroyChildStdio(child: ChildProcess): void {
  for (const stream of child.stdio) {
    if (stream !== null && stream !== undefined && "destroy" in stream && typeof stream.destroy === "function") {
      try { stream.destroy(); } catch { /* ignore */ }
    }
  }
}

const SILENT_HEADLESS_ARGS = [
  "--headless=new",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
  "--mute-audio",
  "--disable-notifications",
  "--disable-extensions",
  "--disable-default-apps",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--no-service-autorun",
  "--metrics-recording-only",
  "--password-store=basic",
  "--use-mock-keychain",
  "--hide-scrollbars",
  "--no-first-run",
  "--no-default-browser-check",
  "--allow-file-access-from-files",
] as const;

function sanitizedChromiumEnv(): NodeJS.ProcessEnv {
  if (globalThis.process.platform !== "linux") return globalThis.process.env;
  // Strip X11/Wayland startup-notification tokens so Linux desktop panels (GNOME/KDE) never
  // flash a "Starting Chrome..." taskbar entry, while keeping DISPLAY/WAYLAND_DISPLAY intact
  // so physical-GPU Vulkan/EGL/VAAPI hardware acceleration stays available.
  const { DESKTOP_STARTUP_ID: _d, XDG_ACTIVATION_TOKEN: _x, ...rest } = globalThis.process.env;
  return rest;
}

async function closeChromiumProcess(
  child: ChildProcess,
  directory: string,
  transport?: CdpTransport,
): Promise<void> {
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit").then(() => true, () => true);
    if (transport !== undefined && transport.isOpen) {
      // Best-effort Browser.close before ending fd 3 so Chromium tears down cleanly across all OSes.
      try {
        transport.send(JSON.stringify({ id: nextCdpMessageId++, method: "Browser.close", params: {} }));
      } catch { /* ignore */ }
    }
    transport?.close();
    const exitedCleanly = await Promise.race([
      exited,
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), GRACEFUL_PIPE_EXIT_MS);
        timer.unref();
      }),
    ]);
    if (!exitedCleanly && child.exitCode === null && child.signalCode === null) {
      await terminateLocalProcessTree(child.pid);
      await exited;
    }
  } else {
    transport?.close();
  }
  destroyChildStdio(child);
  // Retries avoid transient EBUSY/EPERM on Windows right after Chromium releases profile files.
  await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
}

type LaunchedChromiumBrowser = {
  readonly executable: string;
  readonly process: ChildProcess;
  readonly transport: CdpTransport;
  readonly directory: string;
};

async function launchHeadlessChromiumBrowser(input: {
  readonly executable: string;
  readonly width: number;
  readonly height: number;
  readonly signal?: AbortSignal;
}): Promise<LaunchedChromiumBrowser> {
  input.signal?.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), "hypit-picture-chromium-"));
  const windowWidth = Math.max(256, input.width);
  const windowHeight = Math.max(256, input.height);
  const child = spawn(input.executable, [
    ...SILENT_HEADLESS_ARGS,
    ...chromiumGpuLaunchArgs(),
    "--remote-debugging-pipe",
    `--user-data-dir=${join(directory, "profile")}`,
    `--window-size=${windowWidth},${windowHeight}`,
    "about:blank",
  ], {
    detached: globalThis.process.platform !== "win32",
    // All 5 slots MUST be "pipe" (never "ignore" on fd 0) so Windows libuv populates
    // STARTUPINFO.lpReserved2 with exact fd 3 / fd 4 alignment for Chromium's _get_osfhandle().
    stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
    windowsHide: true,
    env: sanitizedChromiumEnv(),
  });
  for (const stream of child.stdio) {
    stream?.on("error", () => undefined);
  }
  // Drain stdout/stderr continuously so Windows's 4 KiB anonymous pipe buffer never fills and deadlocks Chromium.
  child.stdout?.resume();
  let stderrTail = "";
  const collectStderr = (chunk: Buffer | string) => {
    stderrTail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (stderrTail.length > STDERR_DIAGNOSTIC_LIMIT) {
      stderrTail = stderrTail.slice(-STDERR_DIAGNOSTIC_LIMIT);
    }
  };
  child.stderr?.on("data", collectStderr);

  const pipeWrite = child.stdio[3] as Writable | null | undefined;
  const pipeRead = child.stdio[4] as Readable | null | undefined;
  let transport: CdpTransport | undefined;
  let stage = "launching Chromium";
  let rejectReadiness!: (error: unknown) => void;
  const cancelled = new Promise<never>((_resolve, reject) => { rejectReadiness = reject; });
  const abort = () => rejectReadiness(input.signal?.reason);
  const timeout = setTimeout(() => rejectReadiness(new Error(`Chromium timed out while ${stage}.`)), 60_000).unref();
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) abort();
  const prepare = async (): Promise<LaunchedChromiumBrowser> => {
    if (!pipeWrite || !pipeRead) {
      throw new Error("Chromium remote debugging pipes (fd 3/4) are unavailable.");
    }
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        child.off("spawn", onSpawn);
        child.off("error", onError);
        child.off("exit", onExit);
      };
      const onSpawn = () => { cleanup(); resolve(); };
      const onError = (error: Error) => { cleanup(); reject(error); };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        const detail = stderrTail.trim();
        reject(new Error(
          `Chromium exited before spawning (${code ?? signal ?? "unknown"})${detail ? `: ${detail}` : "."}`,
        ));
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
      child.once("exit", onExit);
    });
    stage = "connecting to DevTools pipe";
    transport = createPipeCdpTransport(pipeWrite, pipeRead);
    const activeTransport = transport;
    await new Promise<void>((resolve, reject) => {
      const handshakeId = nextCdpMessageId++;
      const cleanup = () => {
        unsubscribeMessage();
        unsubscribeClose();
        child.off("error", onError);
        child.off("exit", onExit);
      };
      const onError = (error: Error) => { cleanup(); reject(error); };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        const detail = stderrTail.trim();
        reject(new Error(
          `Chromium exited before DevTools pipe became ready (${code ?? signal ?? "unknown"})${detail ? `: ${detail}` : "."}`,
        ));
      };
      const unsubscribeClose = activeTransport.onClose(() => {
        cleanup();
        const detail = stderrTail.trim();
        reject(new Error(`Chromium DevTools pipe closed during startup${detail ? `: ${detail}` : "."}`));
      });
      const unsubscribeMessage = activeTransport.onMessage((raw) => {
        let message: ProtocolMessage;
        try {
          message = JSON.parse(raw) as ProtocolMessage;
        } catch {
          return;
        }
        if (message.id !== handshakeId) return;
        cleanup();
        if (message.error !== undefined) {
          reject(new Error(message.error.message ?? "Chromium DevTools handshake failed."));
        } else {
          resolve();
        }
      });
      child.once("error", onError);
      child.once("exit", onExit);
      try {
        activeTransport.send(JSON.stringify({ id: handshakeId, method: "Browser.getVersion", params: {} }));
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
    // Switch stderr from tail collection to zero-allocation drain after startup succeeds.
    child.stderr?.off("data", collectStderr);
    child.stderr?.resume();
    return { executable: input.executable, process: child, transport: activeTransport, directory };
  };
  try {
    return await Promise.race([prepare(), cancelled]);
  } catch (error) {
    child.stderr?.off("data", collectStderr);
    try { await closeChromiumProcess(child, directory, transport); }
    catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Chromium failed to open and its process tree did not close cleanly.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", abort);
  }
}

export class ChromiumPicturePage {
  readonly #process: ChildProcess;
  readonly #transport: CdpTransport;
  readonly #directory: string;
  readonly #sessionId: string;
  readonly #targetId: string;
  readonly #ownsBrowser: boolean;
  readonly #browserContextId: string | undefined;
  readonly #onClosed: (() => void) | undefined;
  readonly #pending = new Map<number, PendingCall>();
  readonly #events = new Map<string, PendingCall[]>();
  readonly #unsubscribeMessage: () => void;
  readonly #unsubscribeClose: () => void;
  readonly gpuInfo: GpuRendererInfo | undefined;
  #closedNotified = false;

  private constructor(
    process: ChildProcess,
    transport: CdpTransport,
    directory: string,
    sessionId: string,
    targetId: string,
    ownsBrowser: boolean,
    gpuInfo?: GpuRendererInfo,
    browserContextId?: string,
    onClosed?: () => void,
  ) {
    this.#process = process;
    this.#transport = transport;
    this.#directory = directory;
    this.#sessionId = sessionId;
    this.#targetId = targetId;
    this.#ownsBrowser = ownsBrowser;
    this.#browserContextId = browserContextId;
    this.#onClosed = onClosed;
    this.gpuInfo = gpuInfo;
    this.#unsubscribeMessage = transport.onMessage((raw) => {
      const message = JSON.parse(raw) as ProtocolMessage;
      if (message.id !== undefined) {
        const pending = this.#pending.get(message.id);
        if (pending === undefined) return;
        this.#pending.delete(message.id);
        if (message.error !== undefined) pending.reject(new Error(message.error.message ?? "Chromium protocol call failed."));
        else pending.resolve(message.result);
      } else if (message.method !== undefined) {
        if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") {
          const text = (message.params.args ?? []).map(a => String(a.value ?? a.description ?? "")).join(" ");
          if (text.includes("[hypit:webgpu]")) console.error(text);
        }
        const key = `${message.sessionId ?? "browser"}:${message.method}`;
        for (const call of this.#events.get(key) ?? []) call.resolve(undefined);
        this.#events.delete(key);
      }
    });
    this.#unsubscribeClose = transport.onClose(() => {
      const error = new Error("Chromium DevTools connection closed.");
      for (const call of this.#pending.values()) call.reject(error);
      this.#pending.clear();
      for (const calls of this.#events.values()) for (const call of calls) call.reject(error);
      this.#events.clear();
    });
  }

  #detach(): void {
    this.#unsubscribeMessage();
    this.#unsubscribeClose();
    this.#pending.clear();
    this.#events.clear();
  }

  static async open(input: { readonly executable: string; readonly url: string; readonly width: number; readonly height: number;
    readonly selection: readonly { readonly startFrame: number; readonly endFrameExclusive: number }[];
    readonly signal?: AbortSignal }): Promise<ChromiumPicturePage> {
    input.signal?.throwIfAborted();
    const launched = await launchHeadlessChromiumBrowser({
      executable: input.executable,
      width: input.width,
      height: input.height,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    let stage = "creating the capture page";
    let rejectReadiness!: (error: unknown) => void;
    const cancelled = new Promise<never>((_resolve, reject) => { rejectReadiness = reject; });
    const abort = () => rejectReadiness(input.signal?.reason);
    const timeout = setTimeout(() => rejectReadiness(new Error(`Chromium timed out while ${stage}.`)), 60_000).unref();
    input.signal?.addEventListener("abort", abort, { once: true });
    if (input.signal?.aborted) abort();
    const prepare = async () => {
      const provisional = new ChromiumPicturePage(launched.process, launched.transport, launched.directory, "", "", false);
      const target = await provisional.#call("Target.createTarget", { url: "about:blank" }) as { targetId: string };
      const attached = await provisional.#call("Target.attachToTarget", { targetId: target.targetId, flatten: true }) as { sessionId: string };
      const page = new ChromiumPicturePage(launched.process, launched.transport, launched.directory, attached.sessionId, target.targetId, true);
      provisional.#detach();
      await page.#initializeLoadedProgram(input.url, input.width, input.height, input.selection, nextStage => { stage = nextStage; });
      return page;
    };
    try {
      return await Promise.race([prepare(), cancelled]);
    } catch (error) {
      try { await closeChromiumProcess(launched.process, launched.directory, launched.transport); }
      catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Chromium failed to open and its process tree did not close cleanly.");
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", abort);
    }
  }

  /** Open an isolated BrowserContext target inside an existing shared headless browser process. */
  static async openOnBrowser(input: {
    readonly browser: LaunchedChromiumBrowser;
    readonly url: string;
    readonly width: number;
    readonly height: number;
    readonly selection: readonly { readonly startFrame: number; readonly endFrameExclusive: number }[];
    readonly gpuInfo?: GpuRendererInfo;
    readonly signal?: AbortSignal;
    readonly onClosed?: () => void;
  }): Promise<ChromiumPicturePage> {
    input.signal?.throwIfAborted();
    const control = new ChromiumPicturePage(
      input.browser.process,
      input.browser.transport,
      input.browser.directory,
      "",
      "",
      false,
    );
    let browserContextId: string | undefined;
    let targetId: string | undefined;
    let page: ChromiumPicturePage | undefined;
    let stage = "creating an isolated capture context";
    let rejectReadiness!: (error: unknown) => void;
    const cancelled = new Promise<never>((_resolve, reject) => { rejectReadiness = reject; });
    const abort = () => rejectReadiness(input.signal?.reason);
    const timeout = setTimeout(() => rejectReadiness(new Error(`Chromium timed out while ${stage}.`)), 60_000).unref();
    input.signal?.addEventListener("abort", abort, { once: true });
    if (input.signal?.aborted) abort();
    const prepare = async () => {
      try {
        // Keep disposeOnDetach: false so pipe EOF on parent crash cleanly exits Chrome without race-disposing contexts.
        const ctx = await control.#call("Target.createBrowserContext", { disposeOnDetach: false }) as { browserContextId?: string };
        browserContextId = ctx.browserContextId;
      } catch {
        browserContextId = undefined;
      }
      const target = await control.#call("Target.createTarget", {
        url: "about:blank",
        ...(browserContextId === undefined ? {} : { browserContextId, newWindow: true }),
      }) as { targetId: string };
      targetId = target.targetId;
      const attached = await control.#call("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
      page = new ChromiumPicturePage(
        input.browser.process,
        input.browser.transport,
        input.browser.directory,
        attached.sessionId,
        targetId,
        false,
        input.gpuInfo,
        browserContextId,
        input.onClosed,
      );
      control.#detach();
      await page.#initializeLoadedProgram(input.url, input.width, input.height, input.selection, nextStage => { stage = nextStage; });
      return page;
    };
    try {
      return await Promise.race([prepare(), cancelled]);
    } catch (error) {
      control.#detach();
      if (page !== undefined) {
        await page.close().catch(() => undefined);
      } else {
        const cleanup = new ChromiumPicturePage(
          input.browser.process,
          input.browser.transport,
          input.browser.directory,
          "",
          "",
          false,
        );
        try {
          if (input.browser.transport.isOpen) {
            if (targetId !== undefined) {
              await cleanup.#call("Target.closeTarget", { targetId }).catch(() => undefined);
            }
            if (browserContextId !== undefined) {
              await cleanup.#call("Target.disposeBrowserContext", { browserContextId }).catch(() => undefined);
            }
          }
        } finally {
          cleanup.#detach();
        }
        input.onClosed?.();
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", abort);
    }
  }

  async capture(frame: number, transparent: boolean, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    const captured = this.#evaluate(
      `window.__hypitWorkerHost.captureBase64(${frame}, ${Boolean(transparent)}, "png")`,
      true,
    );
    const abort = () => { void this.#evaluate("window.__hypitWorkerHost.cancel()", true).catch(() => undefined); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const data = await captured;
      signal?.throwIfAborted();
      if (typeof data !== "string" || data.length === 0) throw new Error("Picture Worker returned no frame image.");
      return Buffer.from(data, "base64");
    } catch (error) {
      if (signal?.aborted) {
        if (error instanceof Error && error.message.includes("DevTools connection closed")) throw error;
        signal.throwIfAborted();
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  async exportVisualRange(
    request: import("../types.js").WorkerVisualExportRequest,
    signal?: AbortSignal,
  ): Promise<import("../types.js").WorkerVisualExportResult> {
    signal?.throwIfAborted();
    const exported = this.#evaluate(
      `window.__hypitWorkerHost.call("exportVisualRange", ${JSON.stringify({ request })})`,
      true,
    );
    const abort = () => { void this.#evaluate("window.__hypitWorkerHost.cancel()", true).catch(() => undefined); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const value = await exported as import("../types.js").WorkerVisualExportResult | undefined;
      signal?.throwIfAborted();
      if (value === undefined || typeof value.encodedFrames !== "number") {
        throw new Error("Picture Worker visual export returned no summary.");
      }
      return value;
    } catch (error) {
      if (signal?.aborted) {
        if (error instanceof Error && error.message.includes("DevTools connection closed")) throw error;
        signal.throwIfAborted();
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  async exportStills(
    request: import("../types.js").WorkerStillExportRequest,
    signal?: AbortSignal,
  ): Promise<import("../types.js").WorkerStillExportResult> {
    signal?.throwIfAborted();
    const exported = this.#evaluate(
      `window.__hypitWorkerHost.call("exportStills", ${JSON.stringify({ request })})`,
      true,
    );
    const abort = () => { void this.#evaluate("window.__hypitWorkerHost.cancel()", true).catch(() => undefined); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const value = await exported as import("../types.js").WorkerStillExportResult | undefined;
      signal?.throwIfAborted();
      if (value === undefined || typeof value.encodedOutputs !== "number") {
        throw new Error("Picture Worker still export returned no summary.");
      }
      return value;
    } catch (error) {
      if (signal?.aborted) {
        if (error instanceof Error && error.message.includes("DevTools connection closed")) throw error;
        signal.throwIfAborted();
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  async update(update: import("@hypit/picture-program").PictureProgramUpdate): Promise<void> {
    const result = await this.#evaluate(
      `window.__hypitWorkerHost.call("update", ${JSON.stringify({ update })})`,
      true,
    ) as { revision?: number };
    if (result?.revision !== update.revision) throw new Error("Picture Worker did not acknowledge the installed program.");
  }

  async #initializeLoadedProgram(
    url: string,
    _width: number,
    _height: number,
    selection: readonly { readonly startFrame: number; readonly endFrameExclusive: number }[],
    onStage?: (stage: string) => void,
  ): Promise<void> {
    await this.#call("Page.enable", {}, true);
    await this.#call("Runtime.enable", {}, true);
    onStage?.("loading the Picture Worker host");
    const hostUrl = new URL("__hypit_runtime/host.html", url).href;
    const navigation = this.#call("Page.navigate", { url: hostUrl }, true).then(value => {
      const { errorText } = value as { errorText?: string };
      if (errorText !== undefined) throw new Error(`Cannot load the Picture Worker host: ${errorText}.`);
    });
    await Promise.all([this.#event("Page.loadEventFired"), navigation]);
    onStage?.("initializing the Picture Worker");
    await this.#evaluate("window.__hypitWorkerHost.ready", true);
    onStage?.("preparing the Picture program");
    await this.#evaluate(`window.__hypitWorkerHost.call("prepare", ${JSON.stringify({ selection })})`, true);
    onStage?.("initializing GPU context");
    const rawGpuInfo = await this.#evaluate(
      'window.__hypitWorkerHost.call("ensureGpuReady")',
      true,
    ).catch(() => undefined);
    const gpuInfo: GpuRendererInfo | undefined = rawGpuInfo !== null && typeof rawGpuInfo === "object"
      && typeof (rawGpuInfo as { renderer?: unknown }).renderer === "string"
      ? {
          vendor: String((rawGpuInfo as { vendor?: unknown }).vendor ?? ""),
          renderer: (rawGpuInfo as { renderer: string }).renderer,
          hardwareAccelerated: Boolean((rawGpuInfo as { hardwareAccelerated?: unknown }).hardwareAccelerated),
        }
      : undefined;
    if (gpuInfo !== undefined) {
      (this as { gpuInfo: GpuRendererInfo | undefined }).gpuInfo = gpuInfo;
    }
  }

  /**
   * Open a lightweight sibling tab in an isolated BrowserContext inside this already-warm
   * Chromium process: shares GPU + hardware encoder daemon while guaranteeing a dedicated
   * Blink renderer process and main thread so parallel workers never serialize on JS/DOM/SVG.
   */
  async openSibling(input: {
    readonly url: string;
    readonly width: number;
    readonly height: number;
    readonly selection: readonly { readonly startFrame: number; readonly endFrameExclusive: number }[];
    readonly signal?: AbortSignal;
  }): Promise<ChromiumPicturePage> {
    input.signal?.throwIfAborted();
    let browserContextId: string | undefined;
    try {
      // Keep disposeOnDetach: false (see openOnBrowser) so pipe EOF on parent crash cleanly exits Chrome.
      const ctx = await this.#call("Target.createBrowserContext", { disposeOnDetach: false }) as { browserContextId?: string };
      browserContextId = ctx.browserContextId;
    } catch {
      browserContextId = undefined;
    }
    let target: { targetId: string };
    try {
      target = await this.#call("Target.createTarget", {
        url: "about:blank",
        ...(browserContextId === undefined ? {} : { browserContextId, newWindow: true }),
      }) as { targetId: string };
    } catch (error) {
      if (browserContextId !== undefined) {
        await this.#call("Target.disposeBrowserContext", { browserContextId }).catch(() => undefined);
      }
      throw error;
    }
    const attached = await this.#call("Target.attachToTarget", { targetId: target.targetId, flatten: true }) as { sessionId: string };
    const sibling = new ChromiumPicturePage(
      this.#process,
      this.#transport,
      this.#directory,
      attached.sessionId,
      target.targetId,
      false,
      this.gpuInfo,
      browserContextId,
    );
    try {
      await sibling.#initializeLoadedProgram(input.url, input.width, input.height, input.selection);
      input.signal?.throwIfAborted();
      return sibling;
    } catch (error) {
      await sibling.close().catch(() => undefined);
      throw error;
    }
  }

  #closing: Promise<void> | undefined;

  async #disposeWorkerGracefully(): Promise<void> {
    if (!this.#transport.isOpen || this.#sessionId.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#evaluate("window.__hypitWorkerHost?.dispose()", true).catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, WORKER_GRACEFUL_DISPOSE_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    if (this.#closing !== undefined) {
      await this.#closing;
      return;
    }
    this.#closing = this.#closeOnce();
    await this.#closing;
  }

  async #closeOnce(): Promise<void> {
    await this.#disposeWorkerGracefully();
    if (!this.#ownsBrowser) {
      try {
        if (this.#transport.isOpen) {
          if (this.#targetId.length > 0) {
            await this.#call("Target.closeTarget", { targetId: this.#targetId }).catch(() => undefined);
          }
          if (this.#browserContextId !== undefined) {
            await this.#call("Target.disposeBrowserContext", { browserContextId: this.#browserContextId }).catch(() => undefined);
          }
        }
      } finally {
        this.#detach();
        if (!this.#closedNotified) {
          this.#closedNotified = true;
          this.#onClosed?.();
        }
      }
      return;
    }
    this.#detach();
    await closeChromiumProcess(this.#process, this.#directory, this.#transport);
    if (!this.#closedNotified) {
      this.#closedNotified = true;
      this.#onClosed?.();
    }
  }

  async #evaluate(expression: string, awaitPromise: boolean): Promise<unknown> {
    const value = await this.#call("Runtime.evaluate", { expression, awaitPromise, returnByValue: true }, true) as {
      result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (value.exceptionDetails !== undefined) {
      const message = value.exceptionDetails.exception?.description
        ?? value.exceptionDetails.text ?? "Chromium page evaluation failed.";
      if (message.startsWith("AbortError:")) {
        throw new DOMException(message.slice("AbortError:".length).trim() || "Chromium operation aborted.", "AbortError");
      }
      if (message.startsWith("WebCodecsUnavailableError:")) {
        const err = new Error(message.slice("WebCodecsUnavailableError:".length).trim() || "WebCodecs unavailable.");
        err.name = "WebCodecsUnavailableError";
        throw err;
      }
      throw new Error(message);
    }
    return value.result?.value;
  }

  #event(method: string): Promise<void> {
    const key = `${this.#sessionId}:${method}`;
    return new Promise((resolve, reject) => this.#events.set(key, [
      ...(this.#events.get(key) ?? []), { resolve: () => resolve(), reject },
    ]));
  }

  #call(method: string, params: unknown, session = false): Promise<unknown> {
    const id = nextCdpMessageId++;
    const message = { id, method, params, ...(session && this.#sessionId.length > 0 ? { sessionId: this.#sessionId } : {}) };
    return new Promise((resolve, reject) => {
      if (!this.#transport.isOpen) {
        reject(new Error("Chromium DevTools connection closed."));
        return;
      }
      this.#pending.set(id, { resolve, reject });
      try {
        this.#transport.send(JSON.stringify(message));
      } catch (error) {
        this.#pending.delete(id);
        reject(error);
      }
    });
  }
}

const DEFAULT_SHARED_BROWSER_IDLE_MS = 300_000;

/**
 * Host-scoped persistent silent headless Chromium browser shared across thumbnail capture
 * (`openCapture`), single-frame capture, and export workers (`LocalWarmRenderWorker`). Every page runs in an isolated `BrowserContext` inside
 * one background browser process, eliminating repeated macOS Dock flashes, Linux/Windows
 * startup blips, and 1-2s cold Chrome restarts.
 */
export class SharedChromiumBrowser {
  readonly #idleTimeoutMs: number;
  #browser: LaunchedChromiumBrowser | undefined;
  #launching: Promise<LaunchedChromiumBrowser> | undefined;
  #launchingExecutable: string | undefined;
  #gpuInfo: GpuRendererInfo | undefined;
  #activePages = 0;
  readonly #openPages = new Set<ChromiumPicturePage>();
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: { readonly idleTimeoutMs?: number } = {}) {
    this.#idleTimeoutMs = Math.max(15_000, options.idleTimeoutMs ?? DEFAULT_SHARED_BROWSER_IDLE_MS);
  }

  get gpuInfo(): GpuRendererInfo | undefined {
    return this.#gpuInfo;
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #scheduleIdleClose(): void {
    this.#clearIdleTimer();
    if (this.#closed || this.#activePages > 0 || this.#browser === undefined) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (this.#activePages > 0) return;
      void this.#closeCurrentBrowser();
    }, this.#idleTimeoutMs).unref();
  }

  async #closeCurrentBrowser(): Promise<void> {
    this.#clearIdleTimer();
    const current = this.#browser;
    this.#browser = undefined;
    if (current === undefined) return;
    await closeChromiumProcess(current.process, current.directory, current.transport).catch(() => undefined);
  }

  async #ensureBrowser(executable: string, signal?: AbortSignal): Promise<LaunchedChromiumBrowser> {
    if (this.#closed) throw new DOMException("Shared Chromium browser is closed.", "AbortError");
    signal?.throwIfAborted();
    if (
      this.#browser !== undefined
      && this.#browser.executable === executable
      && this.#browser.transport.isOpen
      && this.#browser.process.exitCode === null
      && this.#browser.process.signalCode === null
    ) {
      return this.#browser;
    }
    if (this.#launching !== undefined && this.#launchingExecutable === executable) {
      return await this.#launching;
    }
    if (this.#browser !== undefined) {
      await this.#closeCurrentBrowser();
    }
    this.#launchingExecutable = executable;
    const launchPromise = launchHeadlessChromiumBrowser({
      executable,
      width: 1280,
      height: 720,
    }).then((launched) => {
      if (this.#closed) {
        void closeChromiumProcess(launched.process, launched.directory, launched.transport).catch(() => undefined);
        throw new DOMException("Shared Chromium browser is closed.", "AbortError");
      }
      this.#browser = launched;
      const onGone = () => {
        if (this.#browser === launched) {
          this.#browser = undefined;
          this.#clearIdleTimer();
        }
      };
      launched.transport.onClose(onGone);
      launched.process.once("exit", onGone);
      return launched;
    }).finally(() => {
      if (this.#launching === launchPromise) {
        this.#launching = undefined;
        this.#launchingExecutable = undefined;
      }
    });
    this.#launching = launchPromise;
    return await launchPromise;
  }

  async openPage(input: {
    readonly executable: string;
    readonly url: string;
    readonly width: number;
    readonly height: number;
    readonly selection: readonly { readonly startFrame: number; readonly endFrameExclusive: number }[];
    readonly signal?: AbortSignal;
  }): Promise<ChromiumPicturePage> {
    input.signal?.throwIfAborted();
    this.#clearIdleTimer();
    this.#activePages += 1;
    let released = false;
    let openedPage: ChromiumPicturePage | undefined;
    const release = () => {
      if (openedPage !== undefined) this.#openPages.delete(openedPage);
      if (released) return;
      released = true;
      this.#activePages = Math.max(0, this.#activePages - 1);
      if (this.#activePages === 0) this.#scheduleIdleClose();
    };
    try {
      const browser = await this.#ensureBrowser(input.executable, input.signal);
      input.signal?.throwIfAborted();
      const page = await ChromiumPicturePage.openOnBrowser({
        browser,
        url: input.url,
        width: input.width,
        height: input.height,
        selection: input.selection,
        ...(this.#gpuInfo === undefined ? {} : { gpuInfo: this.#gpuInfo }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        onClosed: release,
      });
      openedPage = page;
      this.#openPages.add(page);
      if (page.gpuInfo !== undefined) this.#gpuInfo = page.gpuInfo;
      return page;
    } catch (error) {
      release();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#clearIdleTimer();
    const pending = this.#launching;
    if (pending !== undefined) {
      await pending.catch(() => undefined);
    }
    if (this.#openPages.size > 0) {
      await Promise.allSettled([...this.#openPages].map((page) => page.close()));
    }
    await this.#closeCurrentBrowser();
  }
}
