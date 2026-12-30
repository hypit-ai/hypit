import { deleteOpfsFile, Mp4Muxer, parseAdtsStream, readOpfsFileBytes, touchOpfsFile } from "@hypit/picture-program";
import type { PictureBrowserDelivery } from "@hypit/picture-program/video";

export type LocalSaveWritableLike = {
  write(data: Uint8Array | { readonly type: "write"; readonly position: number; readonly data: Uint8Array }): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
};

export type LocalSaveFileHandleLike = {
  readonly name?: string;
  createWritable(): Promise<LocalSaveWritableLike>;
};

type WindowWithSavePicker = Window & {
  showSaveFilePicker?(options: {
    readonly suggestedName?: string;
    readonly types?: readonly { readonly description?: string; readonly accept: Readonly<Record<string, readonly string[]>> }[];
  }): Promise<LocalSaveFileHandleLike>;
};

/**
 * Prompt the user for a local MP4 save target synchronously inside a click gesture.
 * Returns `null` when File System Access API is unsupported (caller falls back to Blob download),
 * and rethrows `AbortError` when the user explicitly cancels the save dialog.
 */
export async function pickLocalMp4FileHandle(suggestedName: string): Promise<LocalSaveFileHandleLike | null> {
  const win = typeof window !== "undefined" ? (window as WindowWithSavePicker) : undefined;
  if (typeof win?.showSaveFilePicker !== "function") return null;
  return await win.showSaveFilePicker({
    suggestedName,
    types: [{ description: "MP4 Video", accept: { "video/mp4": [".mp4"] } }],
  });
}

function triggerBlobDownload(bytes: Uint8Array, filename: string): void {
  const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
    type: "video/mp4",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** This browser removed a rendered segment before it was joined. Exporting again renders it again. */
export class MissingDeliverySegmentError extends Error {
  constructor() {
    super("This browser no longer stores part of the video. Export it again.");
    this.name = "MissingDeliverySegmentError";
  }
}

/**
 * Join the segments of a finished delivery and the Host's audio into one MP4, without re-encoding.
 * The file is written to `fileHandle`, or downloaded when the browser cannot write to a chosen file.
 */
export async function saveBrowserDelivery(input: {
  readonly delivery: PictureBrowserDelivery;
  readonly fileHandle: LocalSaveFileHandleLike | null;
  readonly filename: string;
  readonly signal: AbortSignal;
}): Promise<{ readonly bytesWritten: number }> {
  const { delivery, fileHandle, filename, signal } = input;
  const { width, height, frameRate, colorimetry } = delivery;
  const download = async (url: string): Promise<Uint8Array> => {
    const response = await fetch(new URL(url, window.location.origin).href, { cache: "no-store", signal });
    if (!response.ok) throw new Error(`Part of the exported video could not be read (${response.status}).`);
    return new Uint8Array(await response.arrayBuffer());
  };
  const audio = delivery.audioUrl === undefined ? undefined : parseAdtsStream(await download(delivery.audioUrl));
  const writable = await fileHandle?.createWritable();
  let bytesWritten = 0;
  try {
    const muxer = new Mp4Muxer({
      video: { width, height, frameRate, ...(colorimetry === undefined ? {} : { colorimetry }) },
      ...(audio === undefined || audio.frames.length === 0 ? {} : {
        audio: { sampleRate: audio.sampleRate, channels: audio.channels, audioSpecificConfig: audio.audioSpecificConfig },
      }),
      layout: writable === undefined ? "faststart" : "streaming",
      ...(writable === undefined ? {} : {
        sink: {
          async write(chunk) {
            await writable.write(chunk);
            bytesWritten += chunk.byteLength;
          },
          patch: (position, data) => writable.write({ type: "write", position, data }),
          close: () => writable.close(),
        },
      }),
    });
    for (const segment of delivery.segments) {
      signal.throwIfAborted();
      let bytes: Uint8Array | null;
      if (segment.kind === "host") {
        bytes = await download(segment.url);
      } else {
        bytes = await readOpfsFileBytes(segment.opfsKey);
        if (bytes === null) {
          await deleteOpfsFile(segment.opfsKey);
          throw new MissingDeliverySegmentError();
        }
        void touchOpfsFile(segment.opfsKey);
      }
      await muxer.spliceMp4VideoTrack(bytes, undefined, colorimetry);
    }
    for (const frame of audio?.frames ?? []) await muxer.addAacAudioFrame(frame);
    const file = await muxer.finalize();
    if (file !== undefined) {
      bytesWritten = file.byteLength;
      triggerBlobDownload(file, filename);
    }
    return { bytesWritten };
  } catch (error) {
    await writable?.abort?.().catch(() => undefined);
    throw error;
  }
}
