import {
  addExactTemporalValues,
  compareExactTemporalValues,
  exactTemporalZero,
  sealLocalTemporalDomain,
  sealTemporalMap,
  subtractExactTemporalValues,
} from "@hypit/temporal/algebra";
import type { ExactTemporalValue, LocalTemporalDomain, TemporalMap } from "@hypit/temporal/algebra";
import { verifyMediaInspection, verifyMediaInterpretation, verifyMediaStreamSelection } from "./validation.js";
import type {
  AudioMember,
  MediaAudioStream,
  MediaInspection,
  MediaInterpretation,
  MediaPictureStream,
  MediaStreamSelection,
  MediaTimestamp,
  ResolvedMedia,
  MediaResource,
  SignalPictureMember,
} from "./types.js";
import type { VideoPictureInterpretation } from "./rendition.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function exact(value: MediaTimestamp): ExactTemporalValue {
  return { ticks: value.ticks, timeBase: structuredClone(value.timeBase) };
}

function streamDomain(id: string, start: MediaTimestamp, end: MediaTimestamp): LocalTemporalDomain {
  return sealLocalTemporalDomain({ id, duration: subtractExactTemporalValues(exact(end), exact(start)) });
}

function memberMap(
  media: LocalTemporalDomain,
  authorityStart: ExactTemporalValue,
  source: LocalTemporalDomain,
  sourceStart: ExactTemporalValue,
): TemporalMap {
  const zero = exactTemporalZero();
  const startOnMedia = subtractExactTemporalValues(sourceStart, authorityStart);
  const endOnMedia = subtractExactTemporalValues(addExactTemporalValues(sourceStart, source.duration), authorityStart);
  const targetStart = compareExactTemporalValues(startOnMedia, zero) < 0 ? zero : startOnMedia;
  const targetEnd = compareExactTemporalValues(endOnMedia, media.duration) > 0 ? media.duration : endOnMedia;
  assert(compareExactTemporalValues(targetStart, targetEnd) < 0,
    `Media member ${source.id} does not overlap media domain ${media.id}.`);
  return sealTemporalMap({ stages: [{
    target: media,
    source,
    pieces: [{
      target: { start: targetStart, end: targetEnd },
      sourceAtStart: subtractExactTemporalValues(addExactTemporalValues(authorityStart, targetStart), sourceStart),
      rate: { numerator: 1, denominator: 1 },
    }],
  }] });
}

function audioMemberFromStream(
  domain: LocalTemporalDomain,
  authorityStart: ExactTemporalValue,
  stream: MediaAudioStream,
): AudioMember | undefined {
  if (stream.startPts === undefined || stream.endPts === undefined) return undefined;
  const sourceDomain = streamDomain(`media:audio-source:${stream.index}`, stream.startPts, stream.endPts);
  const presentationStart = exact(stream.startPts);
  const startOnMedia = subtractExactTemporalValues(presentationStart, authorityStart);
  const endOnMedia = subtractExactTemporalValues(addExactTemporalValues(presentationStart, sourceDomain.duration), authorityStart);
  const zero = exactTemporalZero();
  const targetStart = compareExactTemporalValues(startOnMedia, zero) < 0 ? zero : startOnMedia;
  const targetEnd = compareExactTemporalValues(endOnMedia, domain.duration) > 0 ? domain.duration : endOnMedia;
  if (compareExactTemporalValues(targetStart, targetEnd) >= 0) return undefined;
  return {
    streamIndex: stream.index,
    presentationStart,
    sourceDomain,
    map: memberMap(domain, authorityStart, sourceDomain, presentationStart),
    channels: stream.channels,
    sampleRate: stream.sampleRate,
    ...(stream.language === undefined ? {} : { language: stream.language }),
    ...(stream.title === undefined ? {} : { title: stream.title }),
  };
}

export function interpretMedia(input: {
  readonly mediaType: string;
  readonly inspection: MediaInspection;
  readonly selection: MediaStreamSelection;
}): MediaInterpretation {
  verifyMediaInspection(input.inspection);
  verifyMediaStreamSelection(input.selection);
  const picture = input.selection.pictureStreamIndex === undefined ? undefined
    : input.inspection.streams.find((stream): stream is MediaPictureStream =>
      stream.kind === "picture" && stream.index === input.selection.pictureStreamIndex);
  assert(input.selection.pictureStreamIndex === undefined || picture !== undefined,
    `Selected picture stream ${input.selection.pictureStreamIndex} does not exist.`);
  const constantPicture = picture !== undefined && input.mediaType.startsWith("image/")
    && picture.decodedUnitCount === 1;
  const signalPicture = constantPicture ? undefined : picture;
  if (signalPicture !== undefined) {
    assert(signalPicture.startPts !== undefined && signalPicture.endPts !== undefined,
      `Selected picture stream ${signalPicture.index} has no presentation interval.`);
  }
  const audio = input.selection.audioStreamIndex === undefined ? undefined
    : input.inspection.streams.find((stream): stream is MediaAudioStream =>
      stream.kind === "audio" && stream.index === input.selection.audioStreamIndex);
  assert(input.selection.audioStreamIndex === undefined || audio?.startPts !== undefined && audio.endPts !== undefined,
    `Selected audio stream ${input.selection.audioStreamIndex} has no presentation interval.`);
  const authority = input.selection.domainAuthority === "picture" ? signalPicture
    : input.selection.domainAuthority === "audio" ? audio : undefined;
  const hasSignal = signalPicture !== undefined || audio !== undefined;
  assert(!hasSignal || authority?.startPts !== undefined && authority.endPts !== undefined,
    "Temporal media requires an explicit valid domain authority.");
  const authorityStart = authority?.startPts === undefined ? undefined : exact(authority.startPts);
  const domain = authorityStart === undefined || authority?.endPts === undefined ? undefined
    : sealLocalTemporalDomain({ id: "media", duration: subtractExactTemporalValues(exact(authority.endPts), authorityStart) });

  let interpretedPicture: MediaInterpretation["picture"];
  if (constantPicture) {
    assert(picture !== undefined && input.selection.pictureInterpretation !== undefined,
      "Constant picture requires a complete interpretation.");
    interpretedPicture = {
      kind: "constant",
      streamIndex: picture.index,
      interpretation: {
        codedWidth: picture.width,
        codedHeight: picture.height,
        sampleAspectRatio: structuredClone(picture.sampleAspectRatio),
        rotationDegrees: picture.rotationDegrees,
        picture: structuredClone(input.selection.pictureInterpretation),
      },
    };
  } else if (signalPicture?.startPts !== undefined && signalPicture.endPts !== undefined) {
    assert(domain !== undefined && authorityStart !== undefined && input.selection.pictureInterpretation !== undefined,
      "Signal picture requires media domain and interpretation.");
    const sourceDomain = streamDomain("media:picture-source", signalPicture.startPts, signalPicture.endPts);
    const presentationStart = exact(signalPicture.startPts);
    interpretedPicture = {
      kind: "signal",
      streamIndex: signalPicture.index,
      presentationStart,
      sourceDomain,
      map: memberMap(domain, authorityStart, sourceDomain, presentationStart),
      ...(signalPicture.averageFrameRate === undefined ? {} : { averageFrameRate: structuredClone(signalPicture.averageFrameRate) }),
      ...(signalPicture.maxGopFrames === undefined ? {} : { maxGopFrames: signalPicture.maxGopFrames }),
      interpretation: {
        codedWidth: signalPicture.width,
        codedHeight: signalPicture.height,
        sampleAspectRatio: structuredClone(signalPicture.sampleAspectRatio),
        rotationDegrees: signalPicture.rotationDegrees,
        picture: structuredClone(input.selection.pictureInterpretation),
      },
    } satisfies SignalPictureMember;
  }

  let interpretedAudio: AudioMember | undefined;
  let interpretedAudioStreams: AudioMember[] | undefined;
  if (audio?.startPts !== undefined && audio.endPts !== undefined) {
    assert(domain !== undefined && authorityStart !== undefined, "Audio requires a media domain.");
    const selectedMember = audioMemberFromStream(domain, authorityStart, audio);
    assert(selectedMember !== undefined, `Audio stream ${audio.index} does not overlap media domain ${domain.id}.`);
    interpretedAudio = selectedMember;
    const allAudio = input.inspection.streams
      .filter((stream): stream is MediaAudioStream => stream.kind === "audio" && stream.startPts !== undefined && stream.endPts !== undefined)
      .sort((left, right) => left.index - right.index);
    const members: AudioMember[] = [];
    for (const candidate of allAudio) {
      if (candidate.index === audio.index) {
        members.push(selectedMember);
        continue;
      }
      const member = audioMemberFromStream(domain, authorityStart, candidate);
      if (member !== undefined) members.push(member);
    }
    if (members.length > 0) interpretedAudioStreams = members;
  }
  const value: MediaInterpretation = {
    ...(domain === undefined ? {} : { domain }),
    ...(interpretedPicture === undefined ? {} : { picture: interpretedPicture }),
    ...(interpretedAudio === undefined ? {} : { audio: interpretedAudio }),
    ...(interpretedAudioStreams === undefined ? {} : { audioStreams: interpretedAudioStreams }),
  };
  verifyMediaInterpretation(value);
  return structuredClone(value);
}

/** Resolve either an explicitly addressed audio stream or the media asset's default audio stream. */
export function resolveMediaAudioStream(
  interpretation: MediaInterpretation,
  streamIndex?: number,
): AudioMember | undefined {
  if (streamIndex === undefined) return interpretation.audio;
  if (interpretation.audioStreams !== undefined) {
    return interpretation.audioStreams.find((stream) => stream.streamIndex === streamIndex);
  }
  return interpretation.audio?.streamIndex === streamIndex ? interpretation.audio : undefined;
}

export function resolveMedia(resource: MediaResource, interpretation: MediaInterpretation): ResolvedMedia {
  assert(typeof resource.address === "string" && resource.address.length > 0, "Media resource address is empty.");
  assert(typeof resource.mediaType === "string" && resource.mediaType.length > 0, "Media resource type is empty.");
  if (resource.size !== undefined) assert(Number.isSafeInteger(resource.size) && resource.size >= 0, "Media resource size is invalid.");
  verifyMediaInterpretation(interpretation);
  return { resource: structuredClone(resource), interpretation: structuredClone(interpretation) };
}

/** Compute the displayed pixel extent (applying SAR and 90/270-degree display rotation) of a picture interpretation. */
export function videoPictureDisplayExtent(interpretation: VideoPictureInterpretation): {
  readonly widthPx: number;
  readonly heightPx: number;
} {
  let width = interpretation.codedWidth
    * interpretation.sampleAspectRatio.numerator / interpretation.sampleAspectRatio.denominator;
  let height = interpretation.codedHeight;
  if (interpretation.rotationDegrees === 90 || interpretation.rotationDegrees === 270) {
    [width, height] = [height, width];
  }
  assert(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0,
    "Media picture extent is not finite and positive.");
  return { widthPx: width, heightPx: height };
}

export function mediaPictureExtent(picture: NonNullable<MediaInterpretation["picture"]>): {
  readonly widthPx: number;
  readonly heightPx: number;
} {
  return videoPictureDisplayExtent(picture.interpretation);
}
