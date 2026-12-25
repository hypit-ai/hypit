import type { MediaInterpretation, MediaProxyProfile, ResolvedMedia } from "../../index.js";
import type { MediaAssetReference } from "../index.js";
import type { ProjectMediaFiles } from "./types.js";

export type ProjectMediaProxyReason = "not-needed" | "generating" | "unsupported" | "failed";

/**
 * The preview resolution a caller receives. `proxy` points at a cached derived file; `source`
 * preserves today's behavior while a proxy is not needed, not yet written or not representable.
 */
export type ProjectMediaProxyResolution =
  | { readonly state: "proxy"; readonly media: ResolvedMedia }
  | {
      readonly state: "source";
      readonly media: ResolvedMedia;
      readonly reason: ProjectMediaProxyReason;
      readonly diagnostic?: string;
    };

export type ProjectMediaProxyObservation =
  | { readonly state: "absent" }
  | { readonly state: "queued" | "running"; readonly progress: number }
  | { readonly state: "ready"; readonly media: ResolvedMedia }
  | { readonly state: "failed"; readonly diagnostic: string }
  /** The accepted Media needs no derived file for this profile; callers use the source. */
  | { readonly state: "not-applicable"; readonly diagnostic?: string };

export type ProjectMediaProxyExecutor = {
  generate(generation: import("@hypit/media").MediaProxyGeneration): Promise<MediaInterpretation>;
  close(): Promise<void>;
};

export type ProjectMediaProxyOptions = {
  /** Directory this project's proxy files are cached in. */
  readonly directory: string;
  readonly executor: ProjectMediaProxyExecutor;
  /** Optional callback notifying the host-wide disk cache quota manager after committing a proxy. */
  readonly onWrite?: () => void;
};

/** Rebuildable derived picture files. Never an author fact and never part of a Media Asset document. */
export type ProjectMediaProxies = {
  resolve(reference: MediaAssetReference, profile: MediaProxyProfile, files?: ProjectMediaFiles): Promise<ProjectMediaProxyResolution>;
  observe(reference: MediaAssetReference, profile: MediaProxyProfile): ProjectMediaProxyObservation;
  /** Called when a generation completes, so a caller can re-read the Media it was using. */
  subscribe(listener: (change: {
    readonly reference: MediaAssetReference;
    readonly profile: MediaProxyProfile;
  }) => void): () => void;
  close(): Promise<void>;
};
