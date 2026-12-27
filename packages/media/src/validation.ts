import { assertLocalTemporalDomain, assertTemporalMap, compareExactTemporalValues } from "@hypit/temporal/algebra";
import {
  PICTURE_ALPHA_MODES,
  PICTURE_BIT_DEPTHS,
  PICTURE_COLOR_MATRICES,
  PICTURE_COLOR_PRIMARIES,
  PICTURE_COLOR_RANGES,
  PICTURE_COLOR_TRANSFERS,
  type AudioMember,
  type MediaInspection,
  type MediaInterpretation,
  type MediaRational,
  type MediaStreamSelection,
  type MediaTimestamp,
  type PictureInterpretation,
} from "./types.js";

const validPrimaries = new Set<string>(PICTURE_COLOR_PRIMARIES);
const validTransfers = new Set<string>(PICTURE_COLOR_TRANSFERS);
const validMatrices = new Set<string>(PICTURE_COLOR_MATRICES);
const validRanges = new Set<string>(PICTURE_COLOR_RANGES);
const validBitDepths = new Set<number>(PICTURE_BIT_DEPTHS);
const validAlphaModes = new Set<string>(PICTURE_ALPHA_MODES);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function object(value: unknown, subject: string): Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${subject} must be an object.`);
  return value as Record<string, unknown>;
}

function integer(value: unknown, subject: string, positive = false): number {
  assert(Number.isSafeInteger(value) && (value as number) >= (positive ? 1 : 0), `${subject} is invalid.`);
  return value as number;
}

function verifyRational(value: unknown, subject: string): asserts value is MediaRational {
  const item = object(value, subject);
  integer(item.numerator, `${subject}.numerator`, true);
  integer(item.denominator, `${subject}.denominator`, true);
}

function verifyTimestamp(value: unknown, subject: string): asserts value is MediaTimestamp {
  const item = object(value, subject);
  assert(typeof item.ticks === "string" && /^-?(?:0|[1-9][0-9]*)$/u.test(item.ticks), `${subject}.ticks is invalid.`);
  verifyRational(item.timeBase, `${subject}.timeBase`);
}

export function verifyPictureInterpretation(value: unknown, subject = "PictureInterpretation"): asserts value is PictureInterpretation {
  const picture = object(value, subject) as unknown as PictureInterpretation;
  assert(typeof picture.colorPrimaries === "string" && validPrimaries.has(picture.colorPrimaries),
    `${subject}.colorPrimaries (${String(picture.colorPrimaries)}) is unsupported.`);
  assert(typeof picture.colorTransfer === "string" && validTransfers.has(picture.colorTransfer),
    `${subject}.colorTransfer (${String(picture.colorTransfer)}) is unsupported.`);
  assert(typeof picture.colorMatrix === "string" && validMatrices.has(picture.colorMatrix),
    `${subject}.colorMatrix (${String(picture.colorMatrix)}) is unsupported.`);
  assert(typeof picture.colorRange === "string" && validRanges.has(picture.colorRange),
    `${subject}.colorRange (${String(picture.colorRange)}) is unsupported.`);
  assert(typeof picture.bitDepth === "number" && validBitDepths.has(picture.bitDepth),
    `${subject}.bitDepth (${String(picture.bitDepth)}) is unsupported.`);
  if (picture.colorMatrix === "rgb") {
    assert(picture.colorRange === "full", `${subject} RGB matrix requires full colorRange.`);
  }
  assert(typeof picture.alphaMode === "string" && validAlphaModes.has(picture.alphaMode),
    `${subject}.alphaMode (${String(picture.alphaMode)}) is unsupported.`);
}

export function verifyMediaInspection(value: unknown): asserts value is MediaInspection {
  const inspection = object(value, "MediaInspection");
  assert(Array.isArray(inspection.streams), "MediaInspection.streams must be an array.");
  const indexes = new Set<number>();
  for (const [position, raw] of inspection.streams.entries()) {
    const subject = `MediaInspection.streams[${position}]`;
    const stream = object(raw, subject);
    const index = integer(stream.index, `${subject}.index`);
    assert(!indexes.has(index), `MediaInspection repeats stream ${index}.`);
    indexes.add(index);
    assert(typeof stream.codecName === "string" && stream.codecName.length > 0, `${subject}.codecName is invalid.`);
    const disposition = object(stream.disposition, `${subject}.disposition`);
    assert(typeof disposition.default === "boolean" && typeof disposition.attachedPicture === "boolean",
      `${subject}.disposition is invalid.`);
    if (stream.startPts !== undefined || stream.endPts !== undefined) {
      assert(stream.startPts !== undefined && stream.endPts !== undefined, `${subject} presentation span is incomplete.`);
      verifyTimestamp(stream.startPts, `${subject}.startPts`);
      verifyTimestamp(stream.endPts, `${subject}.endPts`);
    }
    if (stream.kind === "picture") {
      integer(stream.decodedUnitCount, `${subject}.decodedUnitCount`);
      integer(stream.width, `${subject}.width`, true);
      integer(stream.height, `${subject}.height`, true);
      verifyRational(stream.sampleAspectRatio, `${subject}.sampleAspectRatio`);
      assert(stream.rotationDegrees === 0 || stream.rotationDegrees === 90
        || stream.rotationDegrees === 180 || stream.rotationDegrees === 270,
      `${subject}.rotationDegrees is invalid.`);
      if (stream.averageFrameRate !== undefined) {
        verifyRational(stream.averageFrameRate, `${subject}.averageFrameRate`);
      }
      if (stream.maxGopFrames !== undefined) {
        integer(stream.maxGopFrames, `${subject}.maxGopFrames`, true);
      }
      const picture = object(stream.picture, `${subject}.picture`);
      for (const key of ["colorPrimaries", "colorTransfer", "colorMatrix", "colorRange"]) {
        const tag = picture[key];
        assert(tag === undefined || (typeof tag === "string" && tag.length > 0), `${subject}.picture.${key} is invalid.`);
      }
      if (picture.bitDepth !== undefined) integer(picture.bitDepth, `${subject}.picture.bitDepth`, true);
      assert(picture.alphaMode === undefined || picture.alphaMode === "opaque" || picture.alphaMode === "straight"
        || picture.alphaMode === "premultiplied", `${subject}.picture.alphaMode is invalid.`);
    } else if (stream.kind === "audio") {
      integer(stream.sampleRate, `${subject}.sampleRate`, true);
      integer(stream.channels, `${subject}.channels`, true);
      integer(stream.decodedSampleFrames, `${subject}.decodedSampleFrames`);
      if (stream.language !== undefined) assert(typeof stream.language === "string", `${subject}.language is invalid.`);
      if (stream.title !== undefined) assert(typeof stream.title === "string", `${subject}.title is invalid.`);
    } else {
      assert(stream.kind === "other" && typeof stream.codecType === "string", `${subject}.kind is invalid.`);
    }
  }
}

export function verifyMediaStreamSelection(value: unknown): asserts value is MediaStreamSelection {
  const item = object(value, "MediaStreamSelection") as MediaStreamSelection;
  if (item.pictureStreamIndex !== undefined) integer(item.pictureStreamIndex, "MediaStreamSelection.pictureStreamIndex");
  if (item.audioStreamIndex !== undefined) integer(item.audioStreamIndex, "MediaStreamSelection.audioStreamIndex");
  if (item.domainAuthority !== undefined) {
    assert(item.domainAuthority === "picture" || item.domainAuthority === "audio", "MediaStreamSelection.domainAuthority is invalid.");
  }
  if (item.pictureInterpretation !== undefined) verifyPictureInterpretation(item.pictureInterpretation);
}

function verifyAudioMember(member: unknown, domainId: string, subject: string): asserts member is AudioMember {
  const item = object(member, subject) as unknown as AudioMember;
  integer(item.streamIndex, `${subject}.streamIndex`);
  assertLocalTemporalDomain(item.sourceDomain);
  assertTemporalMap(item.map);
  assert(item.map.stages[0]?.target.id === domainId, `${subject} map must begin at the media domain.`);
  verifyTimestamp(item.presentationStart, `${subject}.presentationStart`);
  if (item.channels !== undefined) integer(item.channels, `${subject}.channels`, true);
  if (item.sampleRate !== undefined) integer(item.sampleRate, `${subject}.sampleRate`, true);
  if (item.language !== undefined) assert(typeof item.language === "string", `${subject}.language is invalid.`);
  if (item.title !== undefined) assert(typeof item.title === "string", `${subject}.title is invalid.`);
}

export function verifyMediaInterpretation(value: unknown): asserts value is MediaInterpretation {
  const item = object(value, "MediaInterpretation") as MediaInterpretation;
  if (item.domain !== undefined) assertLocalTemporalDomain(item.domain);
  assert(item.picture !== undefined || item.audio !== undefined, "MediaInterpretation must contain picture or audio.");
  if (item.picture !== undefined) {
    const picture = item.picture;
    integer(picture.streamIndex, "MediaInterpretation.picture.streamIndex");
    const interpreted = picture.interpretation;
    integer(interpreted.codedWidth, "MediaInterpretation.picture.codedWidth", true);
    integer(interpreted.codedHeight, "MediaInterpretation.picture.codedHeight", true);
    verifyRational(interpreted.sampleAspectRatio, "MediaInterpretation.picture.sampleAspectRatio");
    assert(interpreted.rotationDegrees === 0 || interpreted.rotationDegrees === 90
      || interpreted.rotationDegrees === 180 || interpreted.rotationDegrees === 270,
    "MediaInterpretation.picture.rotationDegrees is invalid.");
    verifyPictureInterpretation(interpreted.picture, "MediaInterpretation.picture.picture");
    if (picture.kind === "signal") {
      assert(item.domain !== undefined, "Signal picture requires a media domain.");
      assertLocalTemporalDomain(picture.sourceDomain);
      assertTemporalMap(picture.map);
      assert(picture.map.stages[0]?.target.id === item.domain.id, "Picture map must begin at the media domain.");
      verifyTimestamp(picture.presentationStart, "MediaInterpretation.picture.presentationStart");
      if (picture.averageFrameRate !== undefined) {
        verifyRational(picture.averageFrameRate, "MediaInterpretation.picture.averageFrameRate");
      }
      if (picture.maxGopFrames !== undefined) {
        integer(picture.maxGopFrames, "MediaInterpretation.picture.maxGopFrames", true);
      }
    } else assert(picture.kind === "constant", "MediaInterpretation.picture.kind is invalid.");
  }
  if (item.audio !== undefined) {
    assert(item.domain !== undefined, "Audio requires a media domain.");
    verifyAudioMember(item.audio, item.domain.id, "MediaInterpretation.audio");
  }
  if (item.audioStreams !== undefined) {
    assert(item.domain !== undefined, "MediaInterpretation.audioStreams requires a media domain.");
    assert(Array.isArray(item.audioStreams) && item.audioStreams.length > 0, "MediaInterpretation.audioStreams must be a non-empty array.");
    const seen = new Set<number>();
    for (const [position, entry] of item.audioStreams.entries()) {
      verifyAudioMember(entry, item.domain.id, `MediaInterpretation.audioStreams[${position}]`);
      assert(!seen.has(entry.streamIndex), `MediaInterpretation.audioStreams repeats stream ${entry.streamIndex}.`);
      seen.add(entry.streamIndex);
    }
    if (item.audio !== undefined) {
      assert(seen.has(item.audio.streamIndex), "MediaInterpretation.audio must appear in MediaInterpretation.audioStreams.");
    }
  }
  if (item.domain !== undefined) {
    assert(compareExactTemporalValues(item.domain.duration, { ticks: "0", timeBase: { numerator: 1, denominator: 1 } }) > 0,
      "MediaInterpretation.domain must be positive.");
  }
}
