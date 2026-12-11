import { spawn, type ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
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
  child: ChildProcessByStdio<null, Readable, Readable>,
  directory: string,
): Promise<void> {
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    await terminateLocalProcessTree(child.pid);
    await exited;
  }
  child.stdout.destroy();
  child.stderr.destroy();
  await rm(directory, { recursive: true, force: true });
}

type LaunchedChromiumBrowser = {
  readonly executable: string;
  readonly process: ChildProcessByStdio<null, Readable, Readable>;
  readonly socket: WebSocket;
  readonly directory: string;
};

async function launchHeadlessChromiumBrowser(input: {
  readonly executable: string;
  readonly width: number;
  readonly height: number;
  readonly signal?: AbortSignal;
}): Promise<LaunchedChromiumBrowser> {
  input.signal?.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), "hypit-html-chromium-"));
  const windowWidth = Math.max(256, input.width);
  const windowHeight = Math.max(256, input.height);
  const child = spawn(input.executable, [
    ...SILENT_HEADLESS_ARGS,
    ...chromiumGpuLaunchArgs(),
    "--remote-debugging-port=0",
    `--user-data-dir=${join(directory, "profile")}`,
    `--window-size=${windowWidth},${windowHeight}`,
    "about:blank",
  ], {
    detached: globalThis.process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: sanitizedChromiumEnv(),
  });
  let socket: WebSocket | undefined;
  let stage = "opening DevTools";
  let rejectReadiness!: (error: unknown) => void;
  const cancelled = new Promise<never>((_resolve, reject) => { rejectReadiness = reject; });
  const abort = () => rejectReadiness(input.signal?.reason);
  const timeout = setTimeout(() => rejectReadiness(new Error(`Chromium timed out while ${stage}.`)), 60_000).unref();
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) abort();
  const prepare = async (): Promise<LaunchedChromiumBrowser> => {
    const websocket = await new Promise<string>((resolve, reject) => {
      let value = "";
      const inspect = (chunk: Buffer) => {
        value += chunk.toString("utf8");
        const found = /DevTools listening on (ws:\/\/[^\s]+)/u.exec(value);
        if (found !== null) resolve(found[1]!);
      };
      child.stdout.on("data", inspect);
      child.stderr.on("data", inspect);
      child.once("error", reject);
      child.once("exit", code => reject(new Error(`Chromium exited before opening DevTools (${code ?? "signal"}).`)));
    });
    stage = "connecting to DevTools";
    socket = new WebSocket(websocket);
    await new Promise<void>((resolve, reject) => {
      socket!.addEventListener("open", () => resolve(), { once: true });
      socket!.addEventListener("error", () => reject(new Error("Cannot connect to Chromium DevTools.")), { once: true });
    });
    return { executable: input.executable, process: child, socket, directory };
  };
  try {
    return await Promise.race([prepare(), cancelled]);
  } catch (error) {
    socket?.close();
    try { await closeChromiumProcess(child, directory); }
    catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Chromium failed to open and its process tree did not close cleanly.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", abort);
  }
}

export class ChromiumHtmlPage {
  readonly #process: ChildProcessByStdio<null, Readable, Readable>;
  readonly #socket: WebSocket;
  readonly #directory: string;
  readonly #sessionId: string;
  readonly #targetId: string;
  readonly #ownsBrowser: boolean;
  readonly #browserContextId: string | undefined;
  readonly #onClosed: (() => void) | undefined;
  readonly #pending = new Map<number, PendingCall>();
  readonly #events = new Map<string, PendingCall[]>();
  readonly #onMessage: (event: MessageEvent) => void;
  readonly #onClose: () => void;
  readonly gpuInfo: GpuRendererInfo | undefined;
  #lastTransparent: boolean | undefined;
  #closedNotified = false;

  private constructor(
    process: ChildProcessByStdio<null, Readable, Readable>,
    socket: WebSocket,
    directory: string,
    sessionId: string,
    targetId: string,
    ownsBrowser: boolean,
    gpuInfo?: GpuRendererInfo,
    browserContextId?: string,
    onClosed?: () => void,
  ) {
    this.#process = process;
    this.#socket = socket;
    this.#directory = directory;
    this.#sessionId = sessionId;
    this.#targetId = targetId;
    this.#ownsBrowser = ownsBrowser;
    this.#browserContextId = browserContextId;
    this.#onClosed = onClosed;
    this.gpuInfo = gpuInfo;
    this.#onMessage = (event) => {
      const message = JSON.parse(String(event.data)) as ProtocolMessage;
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
    };
    this.#onClose = () => {
      const error = new Error("Chromium DevTools connection closed.");
      for (const call of this.#pending.values()) call.reject(error);
      this.#pending.clear();
      for (const calls of this.#events.values()) for (const call of calls) call.reject(error);
      this.#events.clear();
    };
    socket.addEventListener("message", this.#onMessage);
    socket.addEventListener("close", this.#onClose, { once: true });
  }

  #detach(): void {
    this.#socket.removeEventListener("message", this.#onMessage);
    this.#socket.removeEventListener("close", this.#onClose);
    this.#pending.clear();
    this.#events.clear();
  }

  static async open(input: { readonly executable: string; readonly url: string; readonly width: number; readonly height: number;
    readonly selection: readonly { readonly startFrame: number; readonly endFrameExclusive: number }[];
    readonly signal?: AbortSignal }): Promise<ChromiumHtmlPage> {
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
      const provisional = new ChromiumHtmlPage(launched.process, launched.socket, launched.directory, "", "", false);
      const target = await provisional.#call("Target.createTarget", { url: "about:blank" }) as { targetId: string };
      const attached = await provisional.#call("Target.attachToTarget", { targetId: target.targetId, flatten: true }) as { sessionId: string };
      const page = new ChromiumHtmlPage(launched.process, launched.socket, launched.directory, attached.sessionId, target.targetId, true);
      provisional.#detach();
      await page.#initializeLoadedProgram(input.url, input.width, input.height, input.selection, nextStage => { stage = nextStage; });
      return page;
    };
    try {
      return await Promise.race([prepare(), cancelled]);
    } catch (error) {
      launched.socket.close();
      try { await closeChromiumProcess(launched.process, launched.directory); }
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
  }): Promise<ChromiumHtmlPage> {
    input.signal?.throwIfAborted();
    const control = new ChromiumHtmlPage(
      input.browser.process,
      input.browser.socket,
      input.browser.directory,
      "",
      "",
      false,
    );
    let browserContextId: string | undefined;
    let targetId: string | undefined;
    let page: ChromiumHtmlPage | undefined;
    let stage = "creating an isolated capture context";
    let rejectReadiness!: (error: unknown) => void;
    const cancelled = new Promise<never>((_resolve, reject) => { rejectReadiness = reject; });
    const abort = () => rejectReadiness(input.signal?.reason);
    const timeout = setTimeout(() => rejectReadiness(new Error(`Chromium timed out while ${stage}.`)), 60_000).unref();
    input.signal?.addEventListener("abort", abort, { once: true });
    if (input.signal?.aborted) abort();
    const prepare = async () => {
      try {
        const ctx = await control.#call("Target.createBrowserContext", { disposeOnDetach: true }) as { browserContextId?: string };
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
      page = new ChromiumHtmlPage(
        input.browser.process,
        input.browser.socket,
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
        const cleanup = new ChromiumHtmlPage(
          input.browser.process,
          input.browser.socket,
          input.browser.directory,
          "",
          "",
          false,
        );
        try {
          if (input.browser.socket.readyState === WebSocket.OPEN) {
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
    const applied = this.#evaluate(`window.__hypitFrameProgram.applyFrame(${frame})`, true);
    const abort = () => { void this.#evaluate("window.__hypitFrameProgram.cancelFrame()", true).catch(() => undefined); };
    signal?.addEventListener("abort", abort, { once: true });
    try { await applied; signal?.throwIfAborted(); }
    finally { signal?.removeEventListener("abort", abort); }
    if (this.#lastTransparent !== transparent) {
      await this.#call("Emulation.setDefaultBackgroundColorOverride", transparent
        ? { color: { r: 0, g: 0, b: 0, a: 0 } }
        : {}, true);
      this.#lastTransparent = transparent;
    }
    const result = await this.#call("Page.captureScreenshot", {
      format: "png", fromSurface: true, captureBeyondViewport: false,
    }, true) as { data?: unknown };
    if (typeof result.data !== "string") throw new Error("Chromium returned no frame image.");
    signal?.throwIfAborted();
    return Buffer.from(result.data, "base64");
  }

  async exportVisualRange(
    request: import("../types.js").WorkerVisualExportRequest,
    signal?: AbortSignal,
  ): Promise<import("../types.js").WorkerVisualExportResult> {
    signal?.throwIfAborted();
    const exported = this.#evaluate(
      `window.__hypitFrameProgram.exportVisualRange(${JSON.stringify(request)})`,
      true,
    );
    const abort = () => { void this.#evaluate("window.__hypitFrameProgram.cancelFrame()", true).catch(() => undefined); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const value = await exported as import("../types.js").WorkerVisualExportResult | undefined;
      signal?.throwIfAborted();
      if (value === undefined || typeof value.encodedFrames !== "number") {
        throw new Error("Chromium visual export returned no summary.");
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

  async update(update: import("@hypit/picture-program").HtmlProgramUpdate): Promise<void> {
    if (update.state.canvas !== undefined) await this.#call("Emulation.setDeviceMetricsOverride", {
      width: update.state.canvas.width, height: update.state.canvas.height, deviceScaleFactor: 1, mobile: false,
    }, true);
    const result = await this.#evaluate(`window.__hypitFrameProgram.update(${JSON.stringify(update)})`, true) as { revision?: number };
    if (result?.revision !== update.revision) throw new Error("Chromium did not acknowledge the installed program.");
  }

  measure(expression: string): Promise<unknown> {
    return this.#evaluate(expression, true);
  }

  async #initializeLoadedProgram(
    url: string,
    width: number,
    height: number,
    selection: readonly { readonly startFrame: number; readonly endFrameExclusive: number }[],
    onStage?: (stage: string) => void,
  ): Promise<void> {
    await this.#call("Page.enable", {}, true);
    await this.#call("Runtime.enable", {}, true);
    await this.#call("Emulation.setDeviceMetricsOverride", {
      width, height, deviceScaleFactor: 1, mobile: false,
    }, true);
    onStage?.("loading the HTML program");
    const navigation = this.#call("Page.navigate", { url }, true).then(value => {
      const { errorText } = value as { errorText?: string };
      if (errorText !== undefined) throw new Error(`Cannot load the HTML program: ${errorText}.`);
    });
    await Promise.all([this.#event("Page.loadEventFired"), navigation]);
    onStage?.("preparing the HTML program");
    await this.#evaluate(`window.__hypitUsePreparedSourceFrames('/__hypit_source', 'rgba')`, true);
    await this.#evaluate(`window.__hypitFrameProgram.prepare(${JSON.stringify(selection)})`, true);
    onStage?.("initializing GPU context");
    const rawGpuInfo = await this.#evaluate(
      "window.__hypitFrameProgram.ensureGpuReady ? window.__hypitFrameProgram.ensureGpuReady() : window.__hypitFrameProgram.getGpuInfo?.()",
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
  }): Promise<ChromiumHtmlPage> {
    input.signal?.throwIfAborted();
    let browserContextId: string | undefined;
    try {
      const ctx = await this.#call("Target.createBrowserContext", { disposeOnDetach: true }) as { browserContextId?: string };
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
    const sibling = new ChromiumHtmlPage(
      this.#process,
      this.#socket,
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

  async close(): Promise<void> {
    if (!this.#ownsBrowser) {
      try {
        if (this.#socket.readyState === WebSocket.OPEN) {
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
    this.#socket.close();
    await closeChromiumProcess(this.#process, this.#directory);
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
      this.#pending.set(id, { resolve, reject }); this.#socket.send(JSON.stringify(message));
    });
  }
}

const DEFAULT_SHARED_BROWSER_IDLE_MS = 300_000;

/**
 * Host-scoped persistent silent headless Chromium browser shared across thumbnail capture
 * (`openCapture`), layout measurement (`measurePictures`), single-frame capture, and export
 * workers (`LocalWarmRenderWorker`). Every page runs in an isolated `BrowserContext` inside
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
    try { current.socket.close(); } catch { /* ignore */ }
    await closeChromiumProcess(current.process, current.directory).catch(() => undefined);
  }

  async #ensureBrowser(executable: string, signal?: AbortSignal): Promise<LaunchedChromiumBrowser> {
    if (this.#closed) throw new DOMException("Shared Chromium browser is closed.", "AbortError");
    signal?.throwIfAborted();
    if (
      this.#browser !== undefined
      && this.#browser.executable === executable
      && this.#browser.socket.readyState === WebSocket.OPEN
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
        try { launched.socket.close(); } catch { /* ignore */ }
        void closeChromiumProcess(launched.process, launched.directory).catch(() => undefined);
        throw new DOMException("Shared Chromium browser is closed.", "AbortError");
      }
      this.#browser = launched;
      const onGone = () => {
        if (this.#browser === launched) {
          this.#browser = undefined;
          this.#clearIdleTimer();
        }
      };
      launched.socket.addEventListener("close", onGone, { once: true });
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
  }): Promise<ChromiumHtmlPage> {
    input.signal?.throwIfAborted();
    this.#clearIdleTimer();
    this.#activePages += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#activePages = Math.max(0, this.#activePages - 1);
      if (this.#activePages === 0) this.#scheduleIdleClose();
    };
    try {
      const browser = await this.#ensureBrowser(input.executable, input.signal);
      input.signal?.throwIfAborted();
      const page = await ChromiumHtmlPage.openOnBrowser({
        browser,
        url: input.url,
        width: input.width,
        height: input.height,
        selection: input.selection,
        ...(this.#gpuInfo === undefined ? {} : { gpuInfo: this.#gpuInfo }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        onClosed: release,
      });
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
    await this.#closeCurrentBrowser();
  }
}
