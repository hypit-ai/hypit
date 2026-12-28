import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pictureWebGl2BackendRuntime, pictureWorkerRuntime } from "./picture-runtime.js";

/**
 * Node-only static asset resolver for the split Picture Worker runtime
 * (`picture-worker.js`, lazy `picture-webgl2-backend.js`, and `naga_bg.wasm`).
 *
 * Kept strictly separate from the browser-safe `@hypit/picture-program` root export.
 */

export type PictureRuntimeAsset = {
  readonly contentType: string;
  readonly body: Buffer;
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
    return { contentType: "text/javascript; charset=utf-8", body: Buffer.from(pictureWorkerRuntime, "utf8") };
  }
  if (filename === "picture-webgl2-backend.js") {
    return { contentType: "text/javascript; charset=utf-8", body: Buffer.from(pictureWebGl2BackendRuntime, "utf8") };
  }
  if (filename === "naga_bg.wasm") {
    if (cachedWasmBytes === null) {
      cachedWasmBytes = readFileSync(resolveNagaWasmPath());
    }
    return { contentType: "application/wasm", body: cachedWasmBytes };
  }
  return null;
}
