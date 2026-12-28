/**
 * Single authoritative browser WebGL 2 capability & identity probe shared by
 * Dedicated Web Workers (`backend-factory.ts`) and Studio main-thread hosts
 * (`render-diagnostics.ts`, `render-worker-host.ts`).
 *
 * Uses a 1x1 `OffscreenCanvas` (or fallback `<canvas>` on main thread), always
 * passes `failIfMajorPerformanceCaveat: false` so GPU-less software VMs report
 * WebGL 2 availability accurately, and immediately releases the probe context.
 */

export type BrowserWebGl2ProbeIdentity = {
  readonly available: boolean;
  readonly vendor: string | null;
  readonly renderer: string | null;
};

let cachedProbe: BrowserWebGl2ProbeIdentity | undefined;

export function probeBrowserWebGl2Identity(forceRefresh = false): BrowserWebGl2ProbeIdentity {
  if (!forceRefresh && cachedProbe !== undefined) return cachedProbe;
  const result = runWebGl2Probe();
  cachedProbe = result;
  return result;
}

export function hasBrowserWebGl2Support(): boolean {
  return probeBrowserWebGl2Identity().available;
}

function runWebGl2Probe(): BrowserWebGl2ProbeIdentity {
  let canvas: OffscreenCanvas | { width: number; height: number; getContext(id: string, opts?: unknown): unknown } | null = null;
  try {
    if (typeof OffscreenCanvas === "function") {
      canvas = new OffscreenCanvas(1, 1);
    } else if (typeof globalThis !== "undefined") {
      const doc = (globalThis as { readonly document?: { createElement?(tag: string): { width: number; height: number; getContext(id: string, opts?: unknown): unknown } } }).document;
      if (typeof doc?.createElement === "function") {
        canvas = doc.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
      }
    }
    if (!canvas) return { available: false, vendor: null, renderer: null };
    const gl = canvas.getContext("webgl2", {
      powerPreference: "high-performance",
      failIfMajorPerformanceCaveat: false,
      antialias: false,
      depth: false,
      stencil: false,
    }) as {
      readonly VENDOR: number;
      readonly RENDERER: number;
      getExtension(name: string): unknown;
      getParameter(pname: number): unknown;
    } | null;
    if (!gl) return { available: false, vendor: null, renderer: null };
    try {
      const debugExt = gl.getExtension("WEBGL_debug_renderer_info") as {
        readonly UNMASKED_VENDOR_WEBGL: number;
        readonly UNMASKED_RENDERER_WEBGL: number;
      } | null;
      const vendor = String(
        (debugExt ? gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)) || "",
      ).trim();
      const renderer = String(
        (debugExt ? gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) || "",
      ).trim();
      return {
        available: true,
        vendor: vendor || null,
        renderer: renderer || null,
      };
    } finally {
      try {
        const loseCtx = gl.getExtension("WEBGL_lose_context") as { loseContext?(): void } | null;
        loseCtx?.loseContext?.();
      } catch { /* ignore */ }
      try {
        canvas.width = 0;
        canvas.height = 0;
      } catch { /* ignore */ }
    }
  } catch {
    return { available: false, vendor: null, renderer: null };
  }
}
