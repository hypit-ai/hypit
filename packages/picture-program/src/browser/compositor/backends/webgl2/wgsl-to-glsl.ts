import { init as initNaga, translate, type GlslReflection } from "naga-wasm";

/**
 * Single owner of WGSL -> GLSL ES 300 shader translation for the WebGL 2 backend.
 *
 * Uses upstream `naga-wasm` directly (zero custom shader compiler or regex rewriting)
 * and memoizes translated vertex/fragment pairs by WGSL source + entry points.
 */

export type TranslatedGlslProgram = {
  readonly vertexCode: string;
  readonly fragmentCode: string;
  readonly vertexReflection: GlslReflection;
  readonly fragmentReflection: GlslReflection;
};

let initPromise: Promise<void> | null = null;
const programCache = new Map<string, TranslatedGlslProgram>();

export async function ensureNagaTranslatorReady(wasmSource?: string | URL | BufferSource): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      if (wasmSource !== undefined) {
        await initNaga({ module_or_path: wasmSource });
      } else {
        await initNaga();
      }
    })();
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
  if (cached) return cached;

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
  programCache.set(key, translated);
  return translated;
}

export function clearWgslTranslationCache(): void {
  programCache.clear();
}
