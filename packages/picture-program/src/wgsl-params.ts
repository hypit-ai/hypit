export type WgslParamType =
  | "f32"
  | "i32"
  | "u32"
  | "vec2f"
  | "vec3f"
  | "vec4f"
  | "mat3x3f"
  | "mat4x4f";

export type WgslParamField = {
  readonly name: string;
  readonly type: WgslParamType;
  readonly offset: number;
  readonly size: number;
};

export type WgslParamsLayout = {
  readonly byteLength: number;
  readonly fields: readonly WgslParamField[];
};

const WGSL_TIME_UNIFORM_RE = /\bb\.(?:u_time|u_frame|u_source_time|u_source_velocity|u_spatial_velocity)\b/u;
const WGSL_SPATIAL_VELOCITY_RE = /\bb\.u_spatial_velocity\b/u;
const WGSL_PARAMS_STRUCT_RE = /\bstruct\s+Params\s*\{([\s\S]*?)\}/u;
const WGSL_FRAGMENT_MAIN_RE = /((?:@[A-Za-z_][A-Za-z0-9_]*(?:\s*\([^)]*\))?\s*)+)fn\s+main\s*\(/u;
const WGSL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const WGSL_RESERVED_HEADER_STRUCT_RE = /\bstruct\s+(FullOut|Builtins)\b/u;
const WGSL_RESERVED_VERTEX_FN_RE = /\bfn\s+vs_full\s*\(/u;
const WGSL_ANY_GROUP_RE = /@group\s*\(\s*([^)]*)\s*\)/iu;
const WGSL_MODULE_DECL_RE = /\b(?:var(?:\s*<[^>]*>)?|let|const|override|fn|struct|alias)\s+([A-Za-z_][A-Za-z0-9_]*)\b/gu;
const WGSL_FIELD_ATTR_RE = /@([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(\s*([^)]*?)\s*\))?/gu;
const WGSL_TEX_SAMPLE_RE = /\btextureSample(?:Level|Bias|Grad)?\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\b/gu;
const WGSL_HELPER_SAMPLE_RE = /\bsample_([A-Za-z_][A-Za-z0-9_]*)\s*\(/gu;
const WGSL_RESERVED_HELPER_PREFIX_RE = /^hypit[A-Z0-9_]/u;
const WGSL_MAX_SAMPLED_TEXTURES = 16;
const WGSL_MAX_EXTRA_SAMPLERS = 15;
const WGSL_RESERVED_FRAGMENT_INPUT_NAMES = new Set([
  "b",
  "u",
  "samp",
  "FullOut",
  "Builtins",
  "Params",
  "vs_full",
  "main",
]);

type TypeSpec = {
  readonly canonical: WgslParamType;
  readonly align: number;
  readonly size: number;
};

const WGSL_PARAM_TYPES: Readonly<Record<string, TypeSpec>> = {
  "f32": { canonical: "f32", align: 4, size: 4 },
  "i32": { canonical: "i32", align: 4, size: 4 },
  "u32": { canonical: "u32", align: 4, size: 4 },
  "vec2<f32>": { canonical: "vec2f", align: 8, size: 8 },
  "vec2f": { canonical: "vec2f", align: 8, size: 8 },
  "vec3<f32>": { canonical: "vec3f", align: 16, size: 12 },
  "vec3f": { canonical: "vec3f", align: 16, size: 12 },
  "vec4<f32>": { canonical: "vec4f", align: 16, size: 16 },
  "vec4f": { canonical: "vec4f", align: 16, size: 16 },
  "mat3x3<f32>": { canonical: "mat3x3f", align: 16, size: 48 },
  "mat3x3f": { canonical: "mat3x3f", align: 16, size: 48 },
  "mat4x4<f32>": { canonical: "mat4x4f", align: 16, size: 64 },
  "mat4x4f": { canonical: "mat4x4f", align: 16, size: 64 },
};

/**
 * Strip WGSL line comments and arbitrarily nested block comments per WGSL spec §3.2 while preserving newlines.
 */
export function stripWgslComments(source: string): string {
  let out = "";
  let i = 0;
  const n = source.length;
  let blockDepth = 0;
  while (i < n) {
    const ch = source[i]!;
    const next = i + 1 < n ? source[i + 1]! : "";
    if (blockDepth > 0) {
      if (ch === "/" && next === "*") {
        blockDepth += 1;
        out += "  ";
        i += 2;
      } else if (ch === "*" && next === "/") {
        blockDepth -= 1;
        out += "  ";
        i += 2;
      } else {
        out += ch === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < n && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      blockDepth = 1;
      out += "  ";
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function hasUnclosedWgslBlockComment(source: string): boolean {
  let i = 0;
  const n = source.length;
  let blockDepth = 0;
  while (i < n) {
    const ch = source[i]!;
    const next = i + 1 < n ? source[i + 1]! : "";
    if (blockDepth > 0) {
      if (ch === "/" && next === "*") { blockDepth += 1; i += 2; }
      else if (ch === "*" && next === "/") { blockDepth -= 1; i += 2; }
      else { i += 1; }
    } else if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
    } else if (ch === "/" && next === "*") {
      blockDepth = 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return blockDepth > 0;
}

function extractWgslModuleScope(stripped: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (ch === "{") {
      depth += 1;
      out += " ";
    } else if (ch === "}") {
      depth = Math.max(0, depth - 1);
      out += " ";
    } else if (depth === 0) {
      out += ch;
    } else {
      out += ch === "\n" ? "\n" : " ";
    }
  }
  return out;
}

/** True when any WGSL pass references a time-varying built-in uniform (`b.u_time`, `b.u_frame`, `b.u_source_time`, `b.u_source_velocity`, or `b.u_spatial_velocity`). */
export function wgslShaderUsesTimeUniforms(
  passes: readonly { readonly fragment?: string }[],
): boolean {
  for (const pass of passes) {
    const src = pass.fragment ?? "";
    if (WGSL_TIME_UNIFORM_RE.test(stripWgslComments(src))) return true;
  }
  return false;
}

/** True when a WGSL source string reads `b.u_spatial_velocity`. */
export function wgslShaderUsesSpatialVelocity(source: string): boolean {
  return WGSL_SPATIAL_VELOCITY_RE.test(stripWgslComments(source));
}

/**
 * Parse an optional `struct Params { ... }` declaration from a WGSL fragment pass
 * (already stripped of comments) and compute exact WGSL/GLSL ES 300 `std140` byte offsets.
 */
function parseWgslParamsLayoutFromStripped(stripped: string, label: string): WgslParamsLayout | null {
  if (!/@fragment\b/u.test(stripped)) {
    throw new Error(`${label} requires a WGSL @fragment entry point.`);
  }
  const match = WGSL_PARAMS_STRUCT_RE.exec(stripped);
  if (match === null) return null;
  const body = match[1]!.trim();
  if (body.length === 0) return null;

  const fields: WgslParamField[] = [];
  const seen = new Set<string>();
  let cursor = 0;
  let maxAlign = 4;

  for (const rawEntry of body.split(",")) {
    const entry = rawEntry.trim();
    if (entry.length === 0) continue;
    const attrPrefixMatch = /^(?:@[A-Za-z_][A-Za-z0-9_]*\s*(?:\([^)]*\))?\s*)+/u.exec(entry);
    const attrPrefix = attrPrefixMatch ? attrPrefixMatch[0] : "";
    const cleaned = entry.slice(attrPrefix.length).trim();
    const colon = cleaned.indexOf(":");
    if (colon <= 0) {
      throw new Error(`${label} Params field "${entry}" is invalid.`);
    }
    const name = cleaned.slice(0, colon).trim();
    const rawType = cleaned.slice(colon + 1).trim().replace(/\s+/gu, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) || seen.has(name)) {
      throw new Error(`${label} Params field name "${name}" is invalid or repeated.`);
    }
    const spec = WGSL_PARAM_TYPES[rawType];
    if (spec === undefined) {
      throw new Error(`${label} Params field "${name}" has unsupported WGSL uniform type "${rawType}".`);
    }
    const fieldAlign = spec.align;
    const fieldSize = spec.size;
    if (attrPrefix.length > 0) {
      for (const attr of attrPrefix.matchAll(WGSL_FIELD_ATTR_RE)) {
        const attrName = attr[1]!;
        if (attrName === "align" || attrName === "size") {
          throw new Error(
            `${label} Params field "${name}" cannot use @${attrName}; use explicit std140 padding fields so WebGPU and WebGL 2 UBO layouts match.`,
          );
        }
      }
    }
    seen.add(name);
    const offset = Math.ceil(cursor / fieldAlign) * fieldAlign;
    fields.push({ name, type: spec.canonical, offset, size: fieldSize });
    cursor = offset + fieldSize;
    if (fieldAlign > maxAlign) maxAlign = fieldAlign;
  }

  if (fields.length === 0) return null;
  const structAlign = Math.max(16, maxAlign);
  const byteLength = Math.max(16, Math.ceil(cursor / structAlign) * structAlign);
  return { byteLength, fields };
}

export type WgslFragmentPassValidation = {
  readonly layout: WgslParamsLayout | null;
  readonly usesTimeUniforms: boolean;
};

/**
 * Validate structural WGSL fragment-pass contracts that can be verified at compile time
 * before WebGPU/Dawn compilation (entry point `main`, reserved header collisions, binding names,
 * upstream source resolution, baseline WebGPU limits, `struct Params` layout, and time-uniform usage)
 * in a single comment-strip pass.
 */
export function validateWgslFragmentPass(
  source: string,
  passInputs: Readonly<Record<string, string>>,
  availableInputs?: ReadonlySet<string>,
  label = "WGSL shader",
  passSamplers?: Readonly<Record<string, unknown>>,
): WgslFragmentPassValidation {
  if (hasUnclosedWgslBlockComment(source)) {
    throw createFatalGpuRenderError(`${label} contains an unclosed WGSL /* block comment.`);
  }
  const stripped = stripWgslComments(source);
  if (/@(?:vertex|compute)\b/u.test(stripped)) {
    throw createFatalGpuRenderError(`${label} fragment pass cannot declare @vertex or @compute entry points.`);
  }
  const fragMatch = WGSL_FRAGMENT_MAIN_RE.exec(stripped);
  if (fragMatch === null || !/@fragment\b/u.test(fragMatch[1]!)) {
    throw createFatalGpuRenderError(`${label} requires a WGSL @fragment fn main(...) entry point.`);
  }
  const structCollision = WGSL_RESERVED_HEADER_STRUCT_RE.exec(stripped);
  if (structCollision !== null) {
    throw createFatalGpuRenderError(`${label} cannot redeclare auto-injected WGSL struct ${structCollision[1]}.`);
  }
  if (WGSL_RESERVED_VERTEX_FN_RE.test(stripped)) {
    throw createFatalGpuRenderError(`${label} cannot redeclare auto-injected WGSL vertex entry point vs_full.`);
  }
  const groupCollision = WGSL_ANY_GROUP_RE.exec(stripped);
  if (groupCollision !== null) {
    throw createFatalGpuRenderError(
      `${label} cannot declare explicit @group(${groupCollision[1]!.trim()}) bindings; Hypit injects @group(0) builtins/textures and @group(1) Params automatically.`,
    );
  }
  let layout: WgslParamsLayout | null;
  try {
    layout = parseWgslParamsLayoutFromStripped(stripped, label);
  } catch (err) {
    throw createFatalGpuRenderError(err instanceof Error ? err.message : String(err), { cause: err });
  }
  const inputEntries = Object.entries(passInputs);
  if (inputEntries.length > WGSL_MAX_SAMPLED_TEXTURES) {
    throw createFatalGpuRenderError(
      `${label} binds ${inputEntries.length} textures, exceeding WebGPU baseline limit of ${WGSL_MAX_SAMPLED_TEXTURES} sampled textures per stage.`,
    );
  }
  const samplerKeys = passSamplers !== undefined ? Object.keys(passSamplers) : [];
  if (samplerKeys.length > WGSL_MAX_EXTRA_SAMPLERS) {
    throw createFatalGpuRenderError(
      `${label} declares ${samplerKeys.length} extra samplers, exceeding WebGPU baseline limit of ${WGSL_MAX_EXTRA_SAMPLERS} (plus default samp = 16).`,
    );
  }
  const samplerGeneratedNames = new Set<string>();
  for (const sName of samplerKeys) {
    samplerGeneratedNames.add(`samp_${sName}`);
    samplerGeneratedNames.add(`sample_${sName}`);
  }
  const reservedGlobals = new Set<string>(["b", "samp", "FullOut", "Builtins", "vs_full"]);
  if (layout !== null) reservedGlobals.add("u");
  for (const [bindingName, sourceKey] of inputEntries) {
    if (!WGSL_IDENTIFIER_RE.test(bindingName)) {
      throw createFatalGpuRenderError(`${label} input binding "${bindingName}" is not a valid WGSL identifier.`);
    }
    if (WGSL_RESERVED_FRAGMENT_INPUT_NAMES.has(bindingName) || samplerGeneratedNames.has(bindingName)) {
      throw createFatalGpuRenderError(`${label} input binding "${bindingName}" collides with a reserved Hypit WGSL symbol.`);
    }
    if (availableInputs !== undefined && !availableInputs.has(sourceKey)) {
      throw createFatalGpuRenderError(`${label} input "${bindingName}" references unknown source "${sourceKey}".`);
    }
    reservedGlobals.add(bindingName);
  }
  for (const gen of samplerGeneratedNames) reservedGlobals.add(gen);
  const moduleScope = extractWgslModuleScope(stripped);
  for (const match of moduleScope.matchAll(WGSL_MODULE_DECL_RE)) {
    const name = match[1]!;
    if (reservedGlobals.has(name) || WGSL_RESERVED_HELPER_PREFIX_RE.test(name)) {
      throw createFatalGpuRenderError(
        `${label} cannot redeclare auto-injected or reserved Hypit WGSL symbol "${name}".`,
      );
    }
  }
  const declaredTextureNames = new Set(inputEntries.map(([bindingName]) => bindingName));
  const declaredSamplerNames = new Set(samplerKeys);
  const samplersByTexture = new Map<string, Set<string>>();
  const recordTextureSampler = (texName: string, samplerName: string): void => {
    if (!declaredTextureNames.has(texName)) return;
    let used = samplersByTexture.get(texName);
    if (used === undefined) {
      used = new Set<string>();
      samplersByTexture.set(texName, used);
    }
    used.add(samplerName);
  };
  for (const match of stripped.matchAll(WGSL_TEX_SAMPLE_RE)) {
    recordTextureSampler(match[1]!, match[2]!);
  }
  for (const match of stripped.matchAll(WGSL_HELPER_SAMPLE_RE)) {
    const helperTarget = match[1]!;
    if (declaredSamplerNames.has(helperTarget)) {
      recordTextureSampler(helperTarget, `samp_${helperTarget}`);
    }
  }
  for (const [texName, usedSamplers] of samplersByTexture) {
    if (usedSamplers.size > 1) {
      throw createFatalGpuRenderError(
        `${label} binds texture "${texName}" with multiple samplers (${[...usedSamplers].sort().join(", ")}); each texture_2d may use at most one sampler per pass for WebGL 2 portability.`,
      );
    }
  }
  return { layout, usesTimeUniforms: WGSL_TIME_UNIFORM_RE.test(stripped) };
}

export const FATAL_GPU_RENDER_ERROR_CODE = "FATAL_GPU_RENDER_ERROR" as const;

export type FatalGpuRenderError = Error & {
  readonly code: typeof FATAL_GPU_RENDER_ERROR_CODE;
};

/** Create a structured deterministic GPU/WGSL render error whose `code` survives Worker RPC & CDP transport. */
export function createFatalGpuRenderError(
  message: string,
  options?: { readonly cause?: unknown },
): FatalGpuRenderError {
  const err = new Error(message, options) as Error & { code: typeof FATAL_GPU_RENDER_ERROR_CODE };
  err.name = "FatalGpuRenderError";
  err.code = FATAL_GPU_RENDER_ERROR_CODE;
  return err;
}

/** True when an error (or any cause in its chain) carries the structured `FATAL_GPU_RENDER_ERROR` code. */
export function isFatalGpuRenderError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth += 1) {
    if ((current as { readonly code?: unknown }).code === FATAL_GPU_RENDER_ERROR_CODE) return true;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return false;
}
