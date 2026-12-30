import type { MediaInterpretation, ResolvedMedia } from "../../index.js";
import type { MediaAssetReference } from "../index.js";
import type { ProjectMediaFiles } from "./types.js";

/**
 * The preview file a caller receives. `proxy` points at a cached derived file; `source` means the
 * proxy is not needed, not written yet, not representable, or failed.
 */
export type ProjectMediaProxyResolution =
  | { readonly state: "proxy"; readonly media: ResolvedMedia }
  | { readonly state: "source"; readonly media: ResolvedMedia };

export type ProjectMediaProxyObservation =
  | { readonly state: "absent" }
  | { readonly state: "queued" | "running" }
  | { readonly state: "ready"; readonly media: ResolvedMedia }
  | { readonly state: "failed"; readonly diagnostic: string }
  /** The accepted Media needs no derived file; callers use the source. */
  | { readonly state: "not-applicable"; readonly diagnostic?: string };

export type ProjectMediaProxyExecutor = {
  /** Version of the encoding recipe. Records written by another recipe are rebuilt. */
  readonly recipe: string;
  /** Encode the proxy and confirm every frame keeps its source time. */
  generate(generation: import("@hypit/media").MediaProxyGeneration): Promise<MediaInterpretation>;
  /** Whether the shared proxy cache still has room for Media the timeline does not use. */
  hasRoom(): Promise<boolean>;
  close(): Promise<void>;
};

export type ProjectMediaProxyOptions = {
  /** Directory this project's proxy files are cached in. */
  readonly directory: string;
  readonly executor: ProjectMediaProxyExecutor;
};

/**
 * Rebuildable derived picture files. Never an author fact and never part of a Media Asset document.
 * The service alone decides which Media gets a proxy and when; readers only look one up.
 */
export type ProjectMediaProxies = {
  /** Look up the proxy of one Media. Never starts a transcode. */
  resolve(reference: MediaAssetReference, files?: ProjectMediaFiles): Promise<ProjectMediaProxyResolution>;
  observe(reference: MediaAssetReference): ProjectMediaProxyObservation;
  /**
   * Media the open timeline uses, most urgent first. The first call starts generation; the rest of
   * the project's Media follows once these are done.
   */
  prioritize(paths: readonly string[]): void;
  /** Discard a recorded failure and queue the Media again. */
  retry(reference: MediaAssetReference): Promise<void>;
  /** Called when a proxy becomes readable or its generation fails. */
  subscribe(listener: (reference: MediaAssetReference) => void): () => void;
  close(): Promise<void>;
};
