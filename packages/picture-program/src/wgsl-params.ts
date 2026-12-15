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

const WGSL_COMMENT_RE = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu;
const WGSL_TIME_UNIFORM_RE = /\bb\.(?:u_time|u_frame|u_source_time)\b/u;
const WGSL_PARAMS_STRUCT_RE = /\bstruct\s+Params\s*\{([\s\S]*?)\}/u;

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

export function stripWgslComments(source: string): string {
  return source.replace(WGSL_COMMENT_RE, " ");
}

/** True when any WGSL pass references a time-varying built-in uniform (`b.u_time`, `b.u_frame`, or `b.u_source_time`). */
export function wgslShaderUsesTimeUniforms(passes: readonly { readonly fragment: string }[]): boolean {
  for (const pass of passes) {
    if (WGSL_TIME_UNIFORM_RE.test(stripWgslComments(pass.fragment))) return true;
  }
  return false;
}

/**
 * Parse an optional `struct Params { ... }` declaration from a WGSL fragment pass
 * and compute exact WGSL uniform-address-space byte offsets.
 */
export function parseWgslParamsLayout(source: string, label = "WGSL shader"): WgslParamsLayout | null {
  const stripped = stripWgslComments(source);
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
    // Allow optional leading WGSL attributes like @align(16) or @size(16)
    const cleaned = entry.replace(/^(?:@[A-Za-z_][A-Za-z0-9_]*\s*(?:\([^)]*\))?\s*)+/u, "").trim();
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
    seen.add(name);
    const offset = Math.ceil(cursor / spec.align) * spec.align;
    fields.push({ name, type: spec.canonical, offset, size: spec.size });
    cursor = offset + spec.size;
    if (spec.align > maxAlign) maxAlign = spec.align;
  }

  if (fields.length === 0) return null;
  const structAlign = Math.max(16, maxAlign);
  const byteLength = Math.max(16, Math.ceil(cursor / structAlign) * structAlign);
  return { byteLength, fields };
}
