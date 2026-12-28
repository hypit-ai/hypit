import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pictureWebGl2BackendRuntime, pictureWorkerRuntime } from "./picture-runtime.js";

/**
 * Node-only static asset resolver for the split Picture Worker runtime:
 *   - `picture-worker.js` (always loaded; WebGPU + shared compositor core; zero WebGL 2 / Naga bytes)
 *   - `picture-webgl2-backend.js` (lazy dynamic import only when WebGL 2 backend is selected)
 *   - `naga_bg.wasm` (lazy WASM payload fetched by `picture-webgl2-backend.js`)
 *
 * Kept strictly separate from the browser-safe `@hypit/picture-program` root export.
 */

export type PictureRuntimeAsset = {
  readonly contentType: string;
  readonly body: Buffer;
  /** True for lazy versioned assets (`picture-webgl2-backend.js`, `naga_bg.wasm`) that benefit from caching. */
  readonly cacheable: boolean;
};

let cachedWasmBytes: Buffer | null = null;
const thisDir = dirname(fileURLToPath(import.meta.url));

function resolveNagaWasmPath(): string {
  // When running from built `dist/`, `naga_bg.wasm` sits directly alongside `runtime-assets-node.js`.
  // When running from TypeScript source (`--conditions=hypit-source`), read from sibling `../dist/naga_bg.wasm`.
  return thisDir.endsWith("/src") || thisDir.endsWith("\\src")
    ? resolve(thisDir, "../dist/naga_bg.wasm")
    : resolve(thisDir, "naga_bg.wasm");
}

export function resolvePictureRuntimeAsset(filename: string): PictureRuntimeAsset | null {
  if (filename === "picture-worker.js") {
    return {
      contentType: "text/javascript; charset=utf-8",
      body: Buffer.from(pictureWorkerRuntime, "utf8"),
      cacheable: false,
    };
  }
  if (filename === "picture-webgl2-backend.js") {
    return {
      contentType: "text/javascript; charset=utf-8",
      body: Buffer.from(pictureWebGl2BackendRuntime, "utf8"),
      cacheable: false,
    };
  }
  if (filename === "naga_bg.wasm") {
    if (cachedWasmBytes === null) {
      cachedWasmBytes = readFileSync(resolveNagaWasmPath());
    }
    return {
      contentType: "application/wasm",
      body: cachedWasmBytes,
      cacheable: true,
    };
  }
  return null;
}
