import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type {
  MediaProxyProfile,
  MediaResource,
  ResolvedVideoRendition,
  VideoPackedAlpha,
  VideoPictureInterpretation,
  VideoRenditionIntent,
} from "../../index.js";
import type { MediaAssetReference } from "../index.js";
import type { ProjectMediaFiles } from "./types.js";

export type ProjectMediaRemuxRequest = {
  readonly source: MediaResource;
  readonly streamIndex: number;
  readonly interpretation?: VideoPictureInterpretation;
  readonly signal?: AbortSignal;
};

export type ProjectMediaRemuxResult = {
  readonly resource: MediaResource;
  readonly origin: "remux" | "transcode";
  readonly presentationStart?: ExactTemporalValue;
  readonly interpretation?: VideoPictureInterpretation;
  readonly packedAlpha?: VideoPackedAlpha;
};

/** Host-owned Tier A video normalizer (lossless container remux or BT.709 / stacked-alpha MP4 transcode). */
export type ProjectMediaRemuxExecutor = {
  remux(request: ProjectMediaRemuxRequest): Promise<ProjectMediaRemuxResult | undefined>;
  close(): Promise<void>;
};

export type ResolveProjectVideoRenditionRequest = {
  readonly reference: MediaAssetReference;
  readonly intent: VideoRenditionIntent;
  readonly profile?: MediaProxyProfile;
  readonly files?: ProjectMediaFiles;
  readonly signal?: AbortSignal;
};

export type ResolveVideoResourceRenditionRequest = {
  readonly resource: MediaResource;
  readonly streamIndex: number;
  readonly presentationStart: ExactTemporalValue;
  readonly interpretation: VideoPictureInterpretation;
  readonly signal?: AbortSignal;
};

/**
 * Unified playable video rendition resolver owned by ProjectAssetService.
 * Converges accepted source files, lossless container remuxes, and semantically-equivalent
 * preview proxies into one `ResolvedVideoRendition` contract for all visual consumers.
 */
export type ProjectMediaRenditions = {
  resolveVideo(request: ResolveProjectVideoRenditionRequest): Promise<ResolvedVideoRendition>;
  resolveVideoResource(request: ResolveVideoResourceRenditionRequest): Promise<ResolvedVideoRendition>;
  close(): Promise<void>;
};
