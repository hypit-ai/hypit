import type { HtmlPreviewContent, HtmlPreviewDemand, HtmlPreviewFrame, HtmlPreviewSession } from "@hypit/picture-program/video";
import { diffHtmlProgramState, type HtmlProgramState } from "@hypit/picture-program";
import { openPreviewStage } from "./preview-stage.js";
import { PreviewSourceCache } from "./preview-sources.js";
import type { HtmlCaptureBackend, HtmlFrameCaptureWorker, LocalHtmlRenderOptions } from "./types.js";

type Demand = {
  readonly content: HtmlPreviewContent;
  readonly request: HtmlPreviewDemand;
  readonly resolve: (frame: HtmlPreviewFrame) => void;
  readonly reject: (error: unknown) => void;
  readonly controller: AbortController;
  settled: boolean;
  detach: () => void;
};

const superseded = () => new DOMException("HTML preview demand was superseded.", "AbortError");
const defaultPreviewIdleTimeoutMs = 150_000;

function resolvePreviewIdleTimeoutMs(explicit?: number): number | undefined {
  if (explicit !== undefined) return explicit > 0 ? explicit : undefined;
  const raw = process.env.HYPIT_RENDERER_IDLE_TIMEOUT_MS?.trim();
  if (raw !== undefined && raw.length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed > 0 ? parsed : undefined;
  }
  return defaultPreviewIdleTimeoutMs;
}

/** One renderer, one executing demand and one replaceable pending demand per interactive monitor. */
export function openHtmlPreviewLocally(backend: HtmlCaptureBackend, options: LocalHtmlRenderOptions = {}): HtmlPreviewSession {
  options.signal?.throwIfAborted();
  if (backend.mode !== "frame-buffer") throw new Error("HTML preview requires a frame-buffer backend.");
  const controller = new AbortController();
  const signal = options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal]);
  const sourceCache = new PreviewSourceCache(options.maxDecodedSourceBytes ?? 64 * 1024 * 1024);
  const idleTimeoutMs = resolvePreviewIdleTimeoutMs(options.previewIdleTimeoutMs);
  let content: HtmlPreviewContent | undefined;
  let installed: HtmlPreviewContent | undefined;
  let installedState: HtmlProgramState | undefined;
  let installedRevision = 0;
  let files: Awaited<ReturnType<typeof openPreviewStage>> | undefined;
  let worker: HtmlFrameCaptureWorker | undefined;
  let workerController: AbortController | undefined;
  let pending: Demand | undefined;
  let active: Demand | undefined;
  let pumping: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let sequence = -1;
  const frames = new Map<number, Uint8Array>();
  let frameBytes = 0;

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const scheduleIdleRelease = () => {
    clearIdleTimer();
    if (idleTimeoutMs === undefined || signal.aborted || closing !== undefined || worker === undefined) return;
    if (pumping !== undefined || pending !== undefined || active !== undefined) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (signal.aborted || closing !== undefined || pumping !== undefined || pending !== undefined || active !== undefined || worker === undefined) {
        return;
      }
      // Tier-1 idle sleep: release the heavy headless Chromium/WebGL worker while keeping the session warm.
      void reset().catch(() => undefined);
    }, idleTimeoutMs).unref();
  };

  const finish = (demand: Demand | undefined, error: unknown, result?: HtmlPreviewFrame) => {
    if (demand === undefined || demand.settled) return;
    demand.settled = true;
    demand.detach();
    if (result === undefined) { demand.controller.abort(error); demand.reject(error); }
    else demand.resolve(result);
  };
  const needed = (demand: Demand) => !signal.aborted && !demand.settled && content === demand.content;
  const reset = async () => {
    const oldWorker = worker, oldFiles = files;
    workerController?.abort(); workerController = undefined;
    worker = undefined; files = undefined; installed = undefined; installedState = undefined; installedRevision = 0;
    try { await oldWorker?.close(); }
    finally { await oldFiles?.close(); }
  };
  const perform = async <T>(operation: () => Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const task = operation();
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error("HTML preview renderer exceeded its operation deadline.");
        workerController?.abort(error);
        reject(error);
      }, options.previewOperationTimeoutMs ?? 30_000).unref();
    });
    try { return await Promise.race([task, timeout]); }
    catch (error) { await task.catch(() => undefined); throw error; }
    finally { clearTimeout(timer); }
  };
  const execute = async (demand: Demand): Promise<void> => {
    if (!needed(demand)) return;
    if (installed !== demand.content) {
      const request = { program: demand.content.program, picture: demand.content.picture, frames: [] };
      if (worker === undefined) {
        files = await openPreviewStage(request.program, { ...options, signal }, sourceCache);
        if (!needed(demand)) { await reset(); return; }
        workerController = new AbortController();
        const workerSignal = AbortSignal.any([signal, workerController.signal]);
        worker = await perform(() => backend.createWorker(request, files!, { ...options, signal: workerSignal }));
        frames.clear(); frameBytes = 0;
        installedState = files.state;
        installedRevision = 0;
      } else {
        const next = await files!.update(request.program);
        const update = diffHtmlProgramState(installedState!, next.state, installedRevision, installedRevision + 1);
        if (Object.keys(update.state).length || Object.keys(update.document).length || Object.keys(update.nodes.upsert).length
          || Object.keys(update.spans.upsert).length || update.spans.remove.length
          || Object.keys(update.transforms.upsert).length || update.transforms.remove.length
          || update.nodes.remove.length || Object.keys(update.styles.upsert).length || update.styles.remove.length
          || update.transfers.changes.length || update.transfers.length !== installedState!.document.transfers.length
          || JSON.stringify(installed?.picture) !== JSON.stringify(demand.content.picture)) {
          frames.clear(); frameBytes = 0;
        }
        try { await perform(() => worker!.update(update)); }
        catch (error) { await reset(); throw error; }
        installedState = next.state;
        installedRevision = update.revision;
      }
      installed = demand.content;
    }
    if (!needed(demand)) return;
    const cached = frames.get(demand.request.frame);
    if (cached !== undefined) {
      frames.delete(demand.request.frame); frames.set(demand.request.frame, cached);
      finish(demand, undefined, { ...demand.request, bytes: cached });
      return;
    }
    const bytes = await perform(() => worker!.capture(demand.request.frame, demand.content.picture.alpha === "straight", demand.controller.signal));
    if (needed(demand)) {
      const budget = options.maxPreviewFrameBytes ?? 16 * 1024 * 1024;
      if (bytes.byteLength <= budget) {
        frames.set(demand.request.frame, bytes); frameBytes += bytes.byteLength;
        while (frameBytes > budget) {
          const [oldest, data] = frames.entries().next().value!;
          frames.delete(oldest); frameBytes -= data.byteLength;
        }
      }
      finish(demand, undefined, { ...demand.request, bytes });
    }
  };
  const pump = () => {
    clearIdleTimer();
    if (pumping !== undefined) return;
    pumping = (async () => {
      while (pending !== undefined && !signal.aborted) {
        const demand = pending;
        pending = undefined;
        active = demand;
        try { await execute(demand); }
        catch (error) {
          if (!demand.controller.signal.aborted || signal.aborted || workerController?.signal.aborted) {
            finish(demand, error);
            await reset().catch(() => undefined);
          }
        } finally {
          finish(demand, superseded());
          active = undefined;
        }
      }
    })().finally(() => {
      pumping = undefined;
      // A fulfilled caller can submit its next demand before this finalizer runs.
      if (pending !== undefined && !signal.aborted) pump();
      else scheduleIdleRelease();
    });
  };
  const close = (): Promise<void> => closing ??= Promise.resolve().then(async () => {
    clearIdleTimer();
    controller.abort(new DOMException("HTML preview session is closed.", "AbortError"));
    finish(pending, signal.reason); pending = undefined;
    finish(active, signal.reason);
    await pumping;
    try { await reset(); }
    finally { sourceCache.close(); frames.clear(); content = undefined; signal.removeEventListener("abort", abort); }
  });
  const abort = () => { void close().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });

  return {
    async update(next) {
      if (closing !== undefined) throw new DOMException("HTML preview session is closed.", "AbortError");
      signal.throwIfAborted();
      if (!Number.isSafeInteger(next.revision) || next.revision < 0) throw new Error("HTML preview revision is invalid.");
      if (content !== undefined && next.revision <= content.revision) {
        if (next.revision === content.revision && next.program === content.program && next.picture === content.picture) return;
        throw new Error("HTML preview content revision must increase.");
      }
      content = next;
      finish(pending, superseded()); pending = undefined;
      finish(active, superseded());
    },
    async render(request, requestSignal) {
      if (closing !== undefined) throw new DOMException("HTML preview session is closed.", "AbortError");
      signal.throwIfAborted(); requestSignal?.throwIfAborted();
      if (content === undefined || request.revision !== content.revision) throw superseded();
      if (!Number.isSafeInteger(request.sequence) || request.sequence <= sequence) {
        throw new Error("HTML preview demand sequence must increase.");
      }
      if (!Number.isSafeInteger(request.frame) || request.frame < 0 || request.frame >= content.program.frameCount) {
        throw new Error("HTML preview frame is outside the accepted content.");
      }
      sequence = request.sequence;
      finish(pending, superseded());
      finish(active, superseded());
      const selected = content;
      return await new Promise<HtmlPreviewFrame>((resolve, reject) => {
        const demand: Demand = { content: selected, request, resolve, reject, controller: new AbortController(), settled: false, detach: () => {} };
        const cancel = () => {
          finish(demand, requestSignal?.reason);
          if (pending === demand) pending = undefined;
        };
        demand.detach = () => requestSignal?.removeEventListener("abort", cancel);
        requestSignal?.addEventListener("abort", cancel, { once: true });
        pending = demand;
        pump();
      });
    },
    close,
  };
}
