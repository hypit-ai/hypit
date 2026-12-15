/**
 * Compiled pure Dedicated Web Worker picture runtime placeholder.
 *
 * The authoritative Worker runtime lives in strictly typed TypeScript modules under
 * `src/browser/` (entrypoint `src/browser/entry.ts`, typechecked strictly against `WebWorker` lib
 * with zero DOM globals). During `@hypit/picture-program` build, `scripts/build-browser-runtime.mjs`
 * bundles `src/browser/entry.ts` with esbuild into a self-contained ESM Worker module and writes
 * the embedded string export to `dist/picture-runtime.js`.
 */
export const pictureWorkerRuntime: string = "";
