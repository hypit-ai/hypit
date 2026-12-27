import type { ExactTemporalValue, LocalTemporalDomain, TemporalMap } from "@hypit/temporal/algebra";

export type MediaRational = {
  readonly numerator: number;
  readonly denominator: number;
};

export type MediaTimestamp = {
  readonly ticks: string;
  readonly timeBase: MediaRational;
};

export type PictureColorPrimaries =
  | "bt709"
  | "bt2020"
  | "smpte432"
  | "s-gamut3-cine"
  | "d-gamut"
  | "cinema-gamut";

export type PictureColorTransfer =
  | "bt709"
  | "srgb"
  | "arib-std-b67"
  | "smpte2084"
  | "apple-log"
  | "s-log3"
  | "d-log-m"
  | "c-log3"
  | "linear";

export type PictureColorMatrix = "rgb" | "bt709" | "bt601" | "bt2020nc";
export type PictureColorRange = "limited" | "full";
export type PictureBitDepth = 8 | 10 | 12 | 16;
export type PictureAlphaMode = "opaque" | "straight" | "premultiplied";

export const PICTURE_COLOR_PRIMARIES: readonly PictureColorPrimaries[] = [
  "bt709",
  "bt2020",
  "smpte432",
  "s-gamut3-cine",
  "d-gamut",
  "cinema-gamut",
];

export const PICTURE_COLOR_TRANSFERS: readonly PictureColorTransfer[] = [
  "bt709",
  "srgb",
  "arib-std-b67",
  "smpte2084",
  "apple-log",
  "s-log3",
  "d-log-m",
  "c-log3",
  "linear",
];

export const PICTURE_COLOR_MATRICES: readonly PictureColorMatrix[] = [
  "rgb",
  "bt709",
  "bt601",
  "bt2020nc",
];

export const PICTURE_COLOR_RANGES: readonly PictureColorRange[] = ["limited", "full"];
export const PICTURE_BIT_DEPTHS: readonly PictureBitDepth[] = [8, 10, 12, 16];
export const PICTURE_ALPHA_MODES: readonly PictureAlphaMode[] = ["opaque", "straight", "premultiplied"];

export type PictureObservation = Partial<{
  readonly colorPrimaries: string;
  readonly colorTransfer: string;
  readonly colorMatrix: string;
  readonly colorRange: string;
  readonly bitDepth: number;
  readonly alphaMode: PictureAlphaMode;
}>;

export type PictureInterpretation = {
  readonly colorPrimaries: PictureColorPrimaries;
  readonly colorTransfer: PictureColorTransfer;
  readonly colorMatrix: PictureColorMatrix;
  readonly colorRange: PictureColorRange;
  readonly bitDepth: PictureBitDepth;
  readonly alphaMode: PictureAlphaMode;
};

export type MediaDisposition = {
  readonly default: boolean;
  readonly attachedPicture: boolean;
};

type MediaStreamBase = {
  readonly index: number;
  readonly codecName: string;
  readonly disposition: MediaDisposition;
  readonly startPts?: MediaTimestamp;
  readonly endPts?: MediaTimestamp;
};

export type MediaPictureStream = MediaStreamBase & {
  readonly kind: "picture";
  readonly decodedUnitCount: number;
  readonly width: number;
  readonly height: number;
  readonly sampleAspectRatio: MediaRational;
  readonly rotationDegrees: 0 | 90 | 180 | 270;
  readonly averageFrameRate?: MediaRational;
  /** Maximum observed keyframe interval in frames (derived from container sync-sample/packet index). */
  readonly maxGopFrames?: number;
  readonly picture: PictureObservation;
};

export type MediaAudioStream = MediaStreamBase & {
  readonly kind: "audio";
  readonly sampleRate: number;
  readonly channels: number;
  readonly decodedSampleFrames: number;
  readonly language?: string;
  readonly title?: string;
};

export type MediaOtherStream = MediaStreamBase & {
  readonly kind: "other";
  readonly codecType: string;
};

export type MediaStream = MediaPictureStream | MediaAudioStream | MediaOtherStream;

export type MediaInspection = {
  readonly streams: readonly MediaStream[];
};

export type MediaPictureSelector =
  | { readonly mode: "primary-moving" }
  | { readonly mode: "primary-picture" }
  | { readonly mode: "stream-index"; readonly streamIndex: number }
  | { readonly mode: "none" };

export type MediaAudioSelector =
  | { readonly mode: "default" }
  | { readonly mode: "default-if-present" }
  | { readonly mode: "stream-index"; readonly streamIndex: number }
  | { readonly mode: "none" };

export type MediaSelectionRequest = {
  readonly picture: MediaPictureSelector;
  readonly audio: MediaAudioSelector;
  readonly domainAuthority?: "picture" | "audio";
  readonly pictureInterpretation:
    | { readonly mode: "none" }
    | { readonly mode: "source" }
    | { readonly mode: "explicit"; readonly interpretation: PictureInterpretation };
};

export type MediaStreamSelection = {
  readonly pictureStreamIndex?: number;
  readonly audioStreamIndex?: number;
  readonly domainAuthority?: "picture" | "audio";
  readonly pictureInterpretation?: PictureInterpretation;
};

type InterpretedPicture = {
  readonly codedWidth: number;
  readonly codedHeight: number;
  readonly sampleAspectRatio: MediaRational;
  readonly rotationDegrees: 0 | 90 | 180 | 270;
  readonly picture: PictureInterpretation;
};

export type ConstantPictureMember = {
  readonly kind: "constant";
  readonly streamIndex: number;
  readonly interpretation: InterpretedPicture;
};

export type SignalPictureMember = {
  readonly kind: "signal";
  readonly streamIndex: number;
  readonly presentationStart: ExactTemporalValue;
  readonly sourceDomain: LocalTemporalDomain;
  readonly map: TemporalMap;
  readonly averageFrameRate?: MediaRational;
  /** Maximum observed keyframe interval in frames (derived from container sync-sample/packet index). */
  readonly maxGopFrames?: number;
  readonly interpretation: InterpretedPicture;
};

export type AudioMember = {
  readonly streamIndex: number;
  readonly presentationStart: ExactTemporalValue;
  readonly sourceDomain: LocalTemporalDomain;
  readonly map: TemporalMap;
  readonly channels?: number;
  readonly sampleRate?: number;
  readonly language?: string;
  readonly title?: string;
};

export type MediaInterpretation = {
  readonly domain?: LocalTemporalDomain;
  readonly picture?: ConstantPictureMember | SignalPictureMember;
  /** Default selected audio stream when the media carries audio. */
  readonly audio?: AudioMember;
  /** All usable audio streams imported from the container (includes `audio` when present). */
  readonly audioStreams?: readonly AudioMember[];
};

/** Invocation-local address supplied by the resolving Host. */
export type MediaResource = {
  readonly address: string;
  readonly mediaType: string;
  readonly size?: number;
};

export type ResolvedMedia = {
  readonly resource: MediaResource;
  readonly interpretation: MediaInterpretation;
};
