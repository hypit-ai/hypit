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
const WGSL_COMPUTE_MAIN_RE = /((?:@[A-Za-z_][A-Za-z0-9_]*(?:\s*\([^)]*\))?\s*)+)fn\s+main\s*\(/u;
const WGSL_WORKGROUP_SIZE_RE = /@workgroup_size\s*\(\s*([^)]+)\s*\)/u;
const WGSL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const WGSL_RESERVED_HEADER_STRUCT_RE = /\bstruct\s+(FullOut|Builtins)\b/u;
const WGSL_RESERVED_COMPUTE_STRUCT_RE = /\bstruct\s+Builtins\b/u;
const WGSL_RESERVED_VERTEX_FN_RE = /\bfn\s+vs_full\s*\(/u;
const WGSL_ANY_GROUP_RE = /@group\s*\(\s*([^)]*)\s*\)/iu;
const WGSL_MODULE_DECL_RE = /\b(?:var(?:\s*<[^>]*>)?|let|const|override|fn|struct|alias)\s+([A-Za-z_][A-Za-z0-9_]*)\b/gu;
const WGSL_FIELD_ATTR_RE = /@([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(\s*([^)]*?)\s*\))?/gu;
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
const WGSL_RESERVED_COMPUTE_INPUT_NAMES = new Set([
  "b",
  "u",
  "samp",
  "u_out",
  "Builtins",
  "Params",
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
  passes: readonly { readonly fragment?: string; readonly compute?: string }[],
): boolean {
  for (const pass of passes) {
    const src = pass.compute ?? pass.fragment ?? "";
    if (WGSL_TIME_UNIFORM_RE.test(stripWgslComments(src))) return true;
  }
  return false;
}

/** True when a WGSL source string reads `b.u_spatial_velocity`. */
export function wgslShaderUsesSpatialVelocity(source: string): boolean {
  return WGSL_SPATIAL_VELOCITY_RE.test(stripWgslComments(source));
}

function parseWgslPositiveIntAttr(raw: string, attrName: string, label: string): number {
  const cleaned = raw.trim().replace(/[iu]$/u, "");
  const parsed = /^0x[0-9a-f]+$/iu.test(cleaned)
    ? Number.parseInt(cleaned.slice(2), 16)
    : (/^[1-9]\d*$/u.test(cleaned) ? Number(cleaned) : Number.NaN);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${label} @${attrName}(${raw.trim()}) must be a positive integer literal.`);
  }
  return parsed;
}

/**
 * Parse an optional `struct Params { ... }` declaration from a WGSL fragment or compute pass
 * (already stripped of comments) and compute exact WGSL uniform-address-space byte offsets.
 */
function parseWgslParamsLayoutFromStripped(stripped: string, label: string): WgslParamsLayout | null {
  if (!/@(?:fragment|compute)\b/u.test(stripped)) {
    throw new Error(`${label} requires a WGSL @fragment or @compute entry point.`);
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
    let fieldAlign = spec.align;
    let fieldSize = spec.size;
    if (attrPrefix.length > 0) {
      for (const attr of attrPrefix.matchAll(WGSL_FIELD_ATTR_RE)) {
        const attrName = attr[1]!;
        const attrArg = attr[2];
        if (attrName === "align") {
          if (attrArg === undefined) throw new Error(`${label} Params field "${name}" @align requires an integer argument.`);
          const explicitAlign = parseWgslPositiveIntAttr(attrArg, "align", label);
          if ((explicitAlign & (explicitAlign - 1)) !== 0) {
            throw new Error(`${label} Params field "${name}" @align(${explicitAlign}) must be a power of 2.`);
          }
          if (explicitAlign < spec.align) {
            throw new Error(`${label} Params field "${name}" @align(${explicitAlign}) must be >= required alignment ${spec.align}.`);
          }
          fieldAlign = explicitAlign;
        } else if (attrName === "size") {
          if (attrArg === undefined) throw new Error(`${label} Params field "${name}" @size requires an integer argument.`);
          const explicitSize = parseWgslPositiveIntAttr(attrArg, "size", label);
          if (explicitSize < spec.size) {
            throw new Error(`${label} Params field "${name}" @size(${explicitSize}) must be >= type size ${spec.size}.`);
          }
          fieldSize = explicitSize;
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

const WGSL_TEXTURE_SAMPLE_CALL_RE = /\btextureSample(?:Level|Bias|Grad|Compare|CompareLevel)?\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([A-Za-z_][A-Za-z0-9_]*)/gu;

function validateSingleSamplerPerTexture(
  stripped: string,
  inputNames: ReadonlySet<string>,
  samplerNames: ReadonlySet<string>,
  label: string,
): void {
  const samplersByTexture = new Map<string, Set<string>>();
  const record = (tex: string, sampler: string): void => {
    let set = samplersByTexture.get(tex);
    if (set === undefined) {
      set = new Set<string>();
      samplersByTexture.set(tex, set);
    }
    set.add(sampler);
  };
  for (const match of stripped.matchAll(WGSL_TEXTURE_SAMPLE_CALL_RE)) {
    const tex = match[1]!;
    const sampler = match[2]!;
    if (inputNames.has(tex)) record(tex, sampler);
  }
  for (const sName of samplerNames) {
    if (!inputNames.has(sName)) continue;
    const helperRe = new RegExp(`\\bsample_${sName}\\s*\\(`, "u");
    if (helperRe.test(stripped)) {
      record(sName, `samp_${sName}`);
    }
  }
  for (const [tex, used] of samplersByTexture) {
    if (used.size > 1) {
      const list = [...used].sort().join(", ");
      throw createFatalGpuRenderError(
        `${label} samples texture "${tex}" with multiple samplers (${list}) in the same pass; each input texture may use at most one sampler per pass for cross-backend WGSL compatibility.`,
      );
    }
  }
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
    if (reservedGlobals.has(name)) {
      throw createFatalGpuRenderError(
        `${label} cannot redeclare auto-injected module-scope WGSL binding "${name}".`,
      );
    }
  }
  validateSingleSamplerPerTexture(
    stripped,
    new Set(inputEntries.map(([name]) => name)),
    new Set(samplerKeys),
    label,
  );
  return { layout, usesTimeUniforms: WGSL_TIME_UNIFORM_RE.test(stripped) };
}

export type WgslComputePassValidation = {
  readonly layout: WgslParamsLayout | null;
  readonly workgroupSize: readonly [number, number];
  readonly usesTimeUniforms: boolean;
};

function parseWgslWorkgroupInt(token: string, label: string): number {
  const cleaned = token.trim().replace(/[iu]$/u, "");
  if (!/^(?:[1-9]\d*|0[xX][0-9a-fA-F]+)$/u.test(cleaned)) {
    throw createFatalGpuRenderError(`${label} @workgroup_size component "${token.trim()}" must be a positive integer literal.`);
  }
  const value = Number(cleaned);
  if (!Number.isSafeInteger(value) || value < 1 || value > 256) {
    throw createFatalGpuRenderError(`${label} @workgroup_size component ${value} must be in [1, 256].`);
  }
  return value;
}

/**
 * Validate structural WGSL compute-pass contracts at compile time before WebGPU/Dawn compilation:
 * `@compute @workgroup_size(wx, wy, 1) fn main(...)`, `wx * wy <= 256`, reserved header collisions
 * (`Builtins`, `b`, `samp`, `u_out`, `u`), binding names, upstream source resolution, and `struct Params` layout.
 */
export function validateWgslComputePass(
  source: string,
  passInputs: Readonly<Record<string, string>>,
  availableInputs?: ReadonlySet<string>,
  label = "WGSL compute shader",
  passSamplers?: Readonly<Record<string, unknown>>,
  declaredWorkgroupSize?: readonly [number, number],
): WgslComputePassValidation {
  if (hasUnclosedWgslBlockComment(source)) {
    throw createFatalGpuRenderError(`${label} contains an unclosed WGSL /* block comment.`);
  }
  const stripped = stripWgslComments(source);
  if (/@(?:fragment|vertex)\b/u.test(stripped)) {
    throw createFatalGpuRenderError(`${label} compute pass cannot declare @vertex or @fragment entry points.`);
  }
  const mainMatch = WGSL_COMPUTE_MAIN_RE.exec(stripped);
  if (mainMatch === null || !/@compute\b/u.test(mainMatch[1]!)) {
    throw createFatalGpuRenderError(`${label} requires a WGSL @compute @workgroup_size(wx, wy, 1) fn main(...) entry point.`);
  }
  const wgMatch = WGSL_WORKGROUP_SIZE_RE.exec(mainMatch[1]!);
  if (wgMatch === null) {
    throw createFatalGpuRenderError(`${label} requires an explicit @workgroup_size(wx, wy, 1) attribute on fn main.`);
  }
  const wgParts = wgMatch[1]!.split(",").map(part => part.trim()).filter(part => part.length > 0);
  if (wgParts.length < 1 || wgParts.length > 3) {
    throw createFatalGpuRenderError(`${label} @workgroup_size must have 1 to 3 positive integer arguments.`);
  }
  const wx = parseWgslWorkgroupInt(wgParts[0]!, label);
  const wy = wgParts.length >= 2 ? parseWgslWorkgroupInt(wgParts[1]!, label) : 1;
  const wz = wgParts.length === 3 ? parseWgslWorkgroupInt(wgParts[2]!, label) : 1;
  if (wz !== 1) {
    throw createFatalGpuRenderError(`${label} @workgroup_size z dimension must be 1 for 2D image compute passes.`);
  }
  if (wx * wy > 256) {
    throw createFatalGpuRenderError(`${label} @workgroup_size(${wx}, ${wy}, 1) exceeds WebGPU baseline 256 invocations per workgroup.`);
  }
  if (declaredWorkgroupSize !== undefined && (declaredWorkgroupSize[0] !== wx || declaredWorkgroupSize[1] !== wy)) {
    throw createFatalGpuRenderError(
      `${label} workgroupSize [${declaredWorkgroupSize[0]}, ${declaredWorkgroupSize[1]}] disagrees with WGSL @workgroup_size(${wx}, ${wy}, 1).`,
    );
  }
  if (WGSL_RESERVED_COMPUTE_STRUCT_RE.test(stripped)) {
    throw createFatalGpuRenderError(`${label} cannot redeclare auto-injected WGSL struct Builtins.`);
  }
  const groupCollision = WGSL_ANY_GROUP_RE.exec(stripped);
  if (groupCollision !== null) {
    throw createFatalGpuRenderError(
      `${label} cannot declare explicit @group(${groupCollision[1]!.trim()}) bindings; Hypit injects @group(0) builtins/u_out/textures and @group(1) Params automatically.`,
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
  const reservedGlobals = new Set<string>(["b", "samp", "u_out", "Builtins"]);
  if (layout !== null) reservedGlobals.add("u");
  for (const [bindingName, sourceKey] of inputEntries) {
    if (!WGSL_IDENTIFIER_RE.test(bindingName)) {
      throw createFatalGpuRenderError(`${label} input binding "${bindingName}" is not a valid WGSL identifier.`);
    }
    if (WGSL_RESERVED_COMPUTE_INPUT_NAMES.has(bindingName) || samplerGeneratedNames.has(bindingName)) {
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
    if (reservedGlobals.has(name)) {
      throw createFatalGpuRenderError(
        `${label} cannot redeclare auto-injected module-scope WGSL binding "${name}".`,
      );
    }
  }
  validateSingleSamplerPerTexture(
    stripped,
    new Set(inputEntries.map(([name]) => name)),
    new Set(samplerKeys),
    label,
  );
  return { layout, workgroupSize: [wx, wy], usesTimeUniforms: WGSL_TIME_UNIFORM_RE.test(stripped) };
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

export const UNSUPPORTED_GPU_CAPABILITY_ERROR_CODE = "UNSUPPORTED_GPU_CAPABILITY" as const;

export type UnsupportedGpuCapabilityError = Error & {
  readonly code: typeof UNSUPPORTED_GPU_CAPABILITY_ERROR_CODE;
};

/** Create a structured error when a shader or pass requires a GPU capability unavailable on the active backend (e.g. custom compute on WebGL 2). */
export function createUnsupportedGpuCapabilityError(
  message: string,
  options?: { readonly cause?: unknown },
): UnsupportedGpuCapabilityError {
  const err = new Error(message, options) as Error & { code: typeof UNSUPPORTED_GPU_CAPABILITY_ERROR_CODE };
  err.name = "UnsupportedGpuCapabilityError";
  err.code = UNSUPPORTED_GPU_CAPABILITY_ERROR_CODE;
  return err;
}

export function isUnsupportedGpuCapabilityError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth += 1) {
    if ((current as { readonly code?: unknown }).code === UNSUPPORTED_GPU_CAPABILITY_ERROR_CODE) return true;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return false;
}
