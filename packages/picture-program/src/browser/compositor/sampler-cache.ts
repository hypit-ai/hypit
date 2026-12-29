import {
  normalizePictureSampler,
  type NormalizedPictureSampler,
  type PictureSamplerSpec,
} from "../../gpu-compositor.js";

export type SamplerRequest = PictureSamplerSpec | "linear" | "nearest" | "mip";

export type SamplerCache<S> = {
  resolve(spec: SamplerRequest): S;
  /** Every distinct sampler created so far. */
  values(): Iterable<S>;
};

/** Sampler lookup shared by both drivers: one hardware sampler per normalized state, memoized per request. */
export function createSamplerCache<S>(create: (state: NormalizedPictureSampler) => S): SamplerCache<S> {
  const byState = new Map<string, S>();
  const byName = new Map<string, S>();
  const bySpec = new WeakMap<PictureSamplerSpec, S>();

  function lookup(spec: SamplerRequest): S {
    const state = normalizePictureSampler(spec);
    let sampler = byState.get(state.key);
    if (sampler === undefined) {
      sampler = create(state);
      byState.set(state.key, sampler);
    }
    return sampler;
  }

  return {
    resolve(spec): S {
      let sampler = typeof spec === "string" ? byName.get(spec) : bySpec.get(spec);
      if (sampler === undefined) {
        sampler = lookup(spec);
        if (typeof spec === "string") byName.set(spec, sampler);
        else bySpec.set(spec, sampler);
      }
      return sampler;
    },
    values: () => byState.values(),
  };
}
