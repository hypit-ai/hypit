import { init as initNaga, translate, type GlslReflection } from "naga-wasm";

/**
 * Single owner of WGSL -> GLSL ES 300 shader translation for the WebGL 2 backend.
 *
 * Uses upstream `naga-wasm` directly (zero custom shader compiler or regex rewriting)
 * and memoizes translated vertex/fragment pairs in a bounded cache.
 */

export type TranslatedGlslProgram = {
  readonly vertexCode: string;
  readonly fragmentCode: string;
  readonly vertexReflection: GlslReflection;
  readonly fragmentReflection: GlslReflection;
};

declare const __HYPIT_NAGA_WASM_HASH__: string | undefined;

const MAX_TRANSLATION_CACHE_ENTRIES = 256;

let initPromise: Promise<void> | null = null;
const programCache = new Map<string, TranslatedGlslProgram>();

function resolveDefaultNagaWasmUrl(): URL {
  const rel = typeof __HYPIT_NAGA_WASM_HASH__ === "string" && __HYPIT_NAGA_WASM_HASH__.length > 0
    ? "./naga_bg.wasm?v=" + __HYPIT_NAGA_WASM_HASH__
    : "./naga_bg.wasm";
  return new URL(rel, import.meta.url);
}

export async function ensureNagaTranslatorReady(wasmSource?: string | URL | BufferSource): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      await initNaga({ module_or_path: wasmSource ?? resolveDefaultNagaWasmUrl() });
    })().catch((err: unknown) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
}

export function translateWgslToGlsl300(
  wgslSource: string,
  vsEntry: string,
  fsEntry: string,
): TranslatedGlslProgram {
  const key = vsEntry + "\0" + fsEntry + "\0" + wgslSource;
  const cached = programCache.get(key);
  if (cached) {
    programCache.delete(key);
    programCache.set(key, cached);
    return cached;
  }

  const vsOut = translate({
    from: "wgsl",
    to: "glsl",
    source: wgslSource,
    writeOptions: {
      version: "300 es",
      stage: "vertex",
      entryPoint: vsEntry,
      flags: { adjustCoordinateSpace: true },
    },
  });
  const fsOut = translate({
    from: "wgsl",
    to: "glsl",
    source: wgslSource,
    writeOptions: {
      version: "300 es",
      stage: "fragment",
      entryPoint: fsEntry,
      flags: { adjustCoordinateSpace: true },
    },
  });

  const translated: TranslatedGlslProgram = {
    vertexCode: vsOut.code,
    fragmentCode: fsOut.code,
    vertexReflection: vsOut.reflection,
    fragmentReflection: fsOut.reflection,
  };
  if (programCache.size >= MAX_TRANSLATION_CACHE_ENTRIES) {
    const oldest = programCache.keys().next().value;
    if (oldest !== undefined) programCache.delete(oldest);
  }
  programCache.set(key, translated);
  return translated;
}
