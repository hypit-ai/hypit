import {
  init as initNaga,
  NagaError,
  parseWgsl,
  validate,
  writeGlsl,
  type GlslReflection,
  type InitInput,
} from "naga-wasm";

/**
 * Single owner of WGSL -> GLSL ES 3.00 translation for the lazy WebGL 2 backend.
 *
 * Uses upstream `naga-wasm` directly (zero regex shader rewriting) with
 * `adjustCoordinateSpace: true` so every offscreen FBO remains top-down (`row 0 = top`,
 * `uv.y = 0 = top`, `gl_FragCoord.y = 0.5 = row 0`) identically to WebGPU.
 */

export type TranslatedGlslProgram = {
  readonly vertexCode: string;
  readonly fragmentCode: string;
  readonly vertexReflection: GlslReflection;
  readonly fragmentReflection: GlslReflection;
};

let initPromise: Promise<void> | null = null;
const programCache = new Map<string, TranslatedGlslProgram>();

export async function ensureNagaTranslatorReady(wasmSource?: InitInput): Promise<void> {
  if (!initPromise) {
    const p = (async () => {
      const target: InitInput = wasmSource ?? new URL("./naga_bg.wasm", import.meta.url);
      await initNaga({ module_or_path: target });
    })();
    p.catch(() => {
      if (initPromise === p) initPromise = null;
    });
    initPromise = p;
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

  const mod = parseWgsl(wgslSource);
  try {
    const info = validate(mod);
    try {
      const vsOut = writeGlsl(mod, info, {
        version: "300 es",
        stage: "vertex",
        entryPoint: vsEntry,
        flags: { adjustCoordinateSpace: true },
      });
      const fsOut = writeGlsl(mod, info, {
        version: "300 es",
        stage: "fragment",
        entryPoint: fsEntry,
        flags: { adjustCoordinateSpace: true },
      });
      const translated: TranslatedGlslProgram = {
        vertexCode: vsOut.code,
        fragmentCode: fsOut.code,
        vertexReflection: vsOut.reflection,
        fragmentReflection: fsOut.reflection,
      };
      programCache.set(key, translated);
      return translated;
    } finally {
      info.free();
    }
  } finally {
    mod.free();
  }
}

export function formatNagaWgslError(
  error: unknown,
  headerLineCount: number,
  failurePrefix: string,
): string {
  const raw = error instanceof NagaError
    ? (error.formatted || error.message)
    : (error instanceof Error ? error.message : String(error));
  if (headerLineCount <= 0) {
    return `${failurePrefix} WGSL shader compilation failed:\n  ${raw}`;
  }
  // Adjust Naga `wgsl:<line>:<col>` coordinates back into user shader line space.
  const adjusted = raw.replace(/\bwgsl:(\d+):(\d+)\b/g, (_match, lineStr: string, colStr: string) => {
    const lineNum = Number(lineStr);
    if (Number.isFinite(lineNum) && lineNum > headerLineCount) {
      return `line ${lineNum - headerLineCount}:${colStr}`;
    }
    return `header line ${lineStr}:${colStr}`;
  });
  return `${failurePrefix} WGSL shader compilation failed:\n${adjusted}`;
}

export function clearWgslTranslationCache(): void {
  programCache.clear();
}
