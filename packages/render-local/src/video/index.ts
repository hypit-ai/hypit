import type {
  PictureFrameExecutor,
  PictureVideoExecutor,
} from "@hypit/picture-program/video";
import type { AudioExecutor, ContainerMuxer, MediaToolchain, PictureExecutor } from "../ports.js";

export type LocalPictureVideoExecutorHandle = PictureVideoExecutor & PictureFrameExecutor & {
  readonly media: MediaToolchain;
  readonly audio: AudioExecutor;
  readonly muxer: ContainerMuxer;
  readonly picture: PictureExecutor;
};

/** Present the four Stage 4 ports as the one executor project services deliver through. */
export function createLocalPictureVideoExecutor(ports: {
  readonly media: MediaToolchain;
  readonly audio: AudioExecutor;
  readonly muxer: ContainerMuxer;
  readonly picture: PictureExecutor;
}): LocalPictureVideoExecutorHandle {
  const { audio, picture } = ports;
  return {
    ...ports,
    observeCapabilities: () => picture.observeCapabilities(),
    subscribeCapabilities: listener => picture.subscribeCapabilities?.(listener) ?? (() => {}),
    prepare: (renderer, signal) => picture.prepare(renderer, signal),
    capture: (request, signal) => picture.capture(request, signal),
    captureFrames: (request, signal) => picture.captureFrames(request, signal),
    openCapture: (request, signal) => picture.openCapture(request, signal),
    validateAudio: audio.validateAudio,
    executeAudio: (plan, options) => audio.executeAudio(plan, options),
    executeAudioStems: (plan, options) => audio.executeAudioStems(plan, options),
    executeForBrowser: (plan, options) => picture.executeForBrowser(plan, options),
  };
}
