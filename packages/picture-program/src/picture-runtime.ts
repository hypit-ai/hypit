/**
 * Compiled pure Dedicated Web Worker picture runtime placeholder.
 *
 * The authoritative Worker runtime lives in strictly typed TypeScript modules under
 * `src/browser/` (entrypoint `src/browser/entry.ts`, typechecked strictly against `WebWorker` lib
 * with zero DOM globals). During `@hypit/picture-program` build, `scripts/build-browser-runtime.mjs`
 * bundles `src/browser/entry.ts` (main bundle) and `src/browser/compositor/backends/webgl2/index.ts`
 * (lazy external WebGL 2 backend chunk) with esbuild and writes the embedded string exports to
 * `dist/picture-runtime.js`, plus copies `naga_bg.wasm` to `dist/naga_bg.wasm`.
 */
export const pictureWorkerRuntime: string = "";
export const pictureWebGl2BackendRuntime: string = "";
export const nagaWasmHash: string = "";
