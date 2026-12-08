type Mp4Sample = {
  readonly offset: number;
  readonly size: number;
  readonly timestampUs: number;
  readonly durationUs: number;
  readonly isKey: boolean;
};

type ParsedTrack = {
  readonly bytes: Uint8Array;
  readonly config: VideoDecoderConfig;
  readonly samples: readonly Mp4Sample[];
};

type FrameWaiter = {
  readonly resolve: (frame: VideoFrame) => void;
  readonly reject: (reason: unknown) => void;
};

type SegmentHandle = {
  readonly signature: string;
  readonly url: string;
  trackPromise: Promise<ParsedTrack>;
  track: ParsedTrack | null;
  decoder: VideoDecoder | null;
  currentIndex: number;
  lastFrame: VideoFrame | null;
  needsKey: boolean;
  serial: Promise<void>;
  readonly waiters: Map<number, FrameWaiter>;
  decoderError: unknown;
};

export type SegmentDecoderDeps = {
  readonly waitForFrame: <T>(promise: Promise<T>, signal?: AbortSignal) => Promise<T>;
  readonly presentExternalFrame: (source: CanvasImageSource, density: number) => boolean;
};

export type SegmentDecoderPool = {
  readonly supported: boolean;
  prefetch(signature: string, url: string): void;
  present(signature: string, url: string, localFrame: number, density: number, signal?: AbortSignal): Promise<boolean>;
  clear(): void;
};

/**
 * Self-contained browser ISO BMFF closed-GOP MP4 demuxer + hardware WebCodecs VideoDecoder pool.
 * Must remain free of outer module-level runtime captures so it can be embedded directly in programme documents.
 */
export function createSegmentDecoderPool(deps: SegmentDecoderDeps): SegmentDecoderPool {
  const maxSegments = 4;
  const entries = new Map<string, SegmentHandle>();
  const hex2 = (v: number): string => v.toString(16).padStart(2, "0");

  function readBoxType(view: DataView, offset: number): string {
    return String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3),
    );
  }

  function iterBoxes(
    view: DataView,
    start: number,
    end: number,
    fn: (type: string, contentStart: number, boxEnd: number) => void,
  ): void {
    let pos = start;
    while (pos + 8 <= end) {
      let size = view.getUint32(pos);
      const type = readBoxType(view, pos + 4);
      let header = 8;
      if (size === 1 && pos + 16 <= end) {
        size = view.getUint32(pos + 8) * 4294967296 + view.getUint32(pos + 12);
        header = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < header || pos + size > end) break;
      fn(type, pos + header, pos + size);
      pos += size;
    }
  }

  function parseClosedGopMp4(buffer: ArrayBuffer): ParsedTrack {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let bestTrack: ParsedTrack | null = null;

    const parseTrak = (tStart: number, tEnd: number): void => {
      let timescale = 90_000;
      let isVideo = true;
      let codec: string | null = null;
      let description: Uint8Array | null = null;
      let codedWidth = 0;
      let codedHeight = 0;
      const stts: { count: number; delta: number }[] = [];
      const stsz: number[] = [];
      const stsc: { firstChunk: number; samplesPerChunk: number }[] = [];
      const chunkOffsets: number[] = [];
      const syncSamples = new Set<number>();
      let uniformSize = 0;
      let sampleCount = 0;
      let hasStss = false;

      const parseStbl = (sStart: number, sEnd: number): void => {
        iterBoxes(view, sStart, sEnd, (type, a, b) => {
          if (type === "stsd" && a + 16 <= b) {
            const count = view.getUint32(a + 4);
            if (count >= 1) {
              iterBoxes(view, a + 8, b, (eType, ea, eb) => {
                if (eType === "avc1" || eType === "avc3") {
                  if (ea + 28 <= eb) {
                    codedWidth = view.getUint16(ea + 24);
                    codedHeight = view.getUint16(ea + 26);
                  }
                  if (ea + 78 < eb) {
                    iterBoxes(view, ea + 78, eb, (cType, ca, cb) => {
                      if (cType === "avcC" && ca + 4 <= cb) {
                        const desc = bytes.slice(ca, cb);
                        description = desc;
                        codec = `avc1.${hex2(desc[1] ?? 0)}${hex2(desc[2] ?? 0)}${hex2(desc[3] ?? 0)}`;
                      }
                    });
                  }
                }
              });
            }
          } else if (type === "stts" && a + 8 <= b) {
            const n = view.getUint32(a + 4);
            for (let i = 0; i < n && a + 8 + (i + 1) * 8 <= b; i++) {
              stts.push({ count: view.getUint32(a + 8 + i * 8), delta: view.getUint32(a + 12 + i * 8) });
            }
          } else if (type === "stsz" && a + 12 <= b) {
            uniformSize = view.getUint32(a + 4);
            sampleCount = view.getUint32(a + 8);
            if (uniformSize === 0) {
              for (let i = 0; i < sampleCount && a + 12 + (i + 1) * 4 <= b; i++) {
                stsz.push(view.getUint32(a + 12 + i * 4));
              }
            }
          } else if (type === "stsc" && a + 8 <= b) {
            const n = view.getUint32(a + 4);
            for (let i = 0; i < n && a + 8 + (i + 1) * 12 <= b; i++) {
              stsc.push({
                firstChunk: view.getUint32(a + 8 + i * 12),
                samplesPerChunk: view.getUint32(a + 12 + i * 12),
              });
            }
          } else if (type === "stco" && a + 8 <= b) {
            const n = view.getUint32(a + 4);
            for (let i = 0; i < n && a + 8 + (i + 1) * 4 <= b; i++) {
              chunkOffsets.push(view.getUint32(a + 8 + i * 4));
            }
          } else if (type === "co64" && a + 8 <= b) {
            const n = view.getUint32(a + 4);
            for (let i = 0; i < n && a + 8 + (i + 1) * 8 <= b; i++) {
              chunkOffsets.push(view.getUint32(a + 8 + i * 8) * 4294967296 + view.getUint32(a + 12 + i * 8));
            }
          } else if (type === "stss" && a + 8 <= b) {
            hasStss = true;
            const n = view.getUint32(a + 4);
            for (let i = 0; i < n && a + 8 + (i + 1) * 4 <= b; i++) {
              syncSamples.add(view.getUint32(a + 8 + i * 4) - 1);
            }
          }
        });
      };

      const parseMdia = (mStart: number, mEnd: number): void => {
        iterBoxes(view, mStart, mEnd, (type, a, b) => {
          if (type === "mdhd" && a + 16 <= b) {
            const ver = view.getUint8(a);
            timescale = ver === 1 ? (a + 24 <= b ? view.getUint32(a + 20) : 90_000) : view.getUint32(a + 12);
          } else if (type === "hdlr" && a + 12 <= b) {
            isVideo = readBoxType(view, a + 8) === "vide";
          } else if (type === "minf") {
            iterBoxes(view, a, b, (mt, ma, mb) => { if (mt === "stbl") parseStbl(ma, mb); });
          }
        });
      };

      iterBoxes(view, tStart, tEnd, (type, a, b) => { if (type === "mdia") parseMdia(a, b); });
      if (!isVideo || !codec || !description || sampleCount <= 0 || chunkOffsets.length === 0) return;

      const durations: number[] = [];
      for (const run of stts) {
        for (let i = 0; i < run.count && durations.length < sampleCount; i++) durations.push(run.delta);
      }

      const samples: Mp4Sample[] = [];
      let sampleIdx = 0;
      let dts = 0;
      let stscIdx = 0;
      for (let chunkIdx = 0; chunkIdx < chunkOffsets.length && sampleIdx < sampleCount; chunkIdx++) {
        const chunkNum = chunkIdx + 1;
        while (stscIdx + 1 < stsc.length && (stsc[stscIdx + 1]?.firstChunk ?? Infinity) <= chunkNum) stscIdx++;
        const perChunk = stsc[stscIdx]?.samplesPerChunk ?? 1;
        let offset = chunkOffsets[chunkIdx] ?? 0;
        for (let j = 0; j < perChunk && sampleIdx < sampleCount; j++) {
          const size = uniformSize > 0 ? uniformSize : (stsz[sampleIdx] ?? 0);
          const dur = durations[sampleIdx] ?? (durations[durations.length - 1] ?? 3000);
          const timestampUs = Math.round((dts * 1e6) / Math.max(1, timescale));
          const durationUs = Math.round((dur * 1e6) / Math.max(1, timescale));
          samples.push({ offset, size, timestampUs, durationUs, isKey: !hasStss || syncSamples.has(sampleIdx) });
          offset += size;
          dts += dur;
          sampleIdx++;
        }
      }
      if (samples.length > 0) {
        bestTrack = {
          bytes,
          config: { codec, description, codedWidth, codedHeight, optimizeForLatency: true },
          samples,
        };
      }
    };

    iterBoxes(view, 0, bytes.byteLength, (type, a, b) => {
      if (type === "moov") {
        iterBoxes(view, a, b, (mt, ma, mb) => { if (mt === "trak" && !bestTrack) parseTrak(ma, mb); });
      }
    });
    if (!bestTrack) throw new Error("Invalid closed-GOP MP4 segment.");
    return bestTrack;
  }

  function closeHandle(handle: SegmentHandle): void {
    if (handle.lastFrame) {
      try { handle.lastFrame.close(); } catch { /* ignore */ }
      handle.lastFrame = null;
    }
    if (handle.decoder) {
      try { handle.decoder.close(); } catch { /* ignore */ }
      handle.decoder = null;
    }
    handle.currentIndex = -1;
    handle.needsKey = true;
  }

  function createHandle(signature: string, url: string): SegmentHandle {
    const handle: SegmentHandle = {
      signature,
      url,
      trackPromise: Promise.resolve(null as unknown as ParsedTrack),
      track: null,
      decoder: null,
      currentIndex: -1,
      lastFrame: null,
      needsKey: true,
      serial: Promise.resolve(),
      waiters: new Map(),
      decoderError: null,
    };
    handle.trackPromise = fetch(url).then(res => {
      if (!res.ok) throw new Error(`Segment fetch failed (${res.status}).`);
      return res.arrayBuffer();
    }).then(buf => {
      handle.track = parseClosedGopMp4(buf);
      return handle.track;
    });
    handle.trackPromise.catch(() => {
      if (entries.get(signature) === handle) entries.delete(signature);
    });
    return handle;
  }

  function getOrCreate(signature: string, url: string): SegmentHandle {
    let handle = entries.get(signature);
    if (handle) {
      entries.delete(signature);
      entries.set(signature, handle);
      return handle;
    }
    handle = createHandle(signature, url);
    entries.set(signature, handle);
    while (entries.size > maxSegments) {
      const oldest = entries.entries().next().value;
      if (!oldest) break;
      const [oldSig, oldHandle] = oldest;
      if (oldHandle === handle) break;
      entries.delete(oldSig);
      closeHandle(oldHandle);
    }
    return handle;
  }

  function ensureDecoder(handle: SegmentHandle, track: ParsedTrack): VideoDecoder {
    if (handle.decoder && handle.decoder.state === "configured" && !handle.decoderError) {
      return handle.decoder;
    }
    if (handle.decoder) {
      try { handle.decoder.close(); } catch { /* ignore */ }
    }
    handle.decoderError = null;
    handle.currentIndex = -1;
    handle.needsKey = true;
    const dec = new VideoDecoder({
      output(frame) {
        const ts = frame.timestamp;
        const waiter = handle.waiters.get(ts);
        if (waiter) {
          handle.waiters.delete(ts);
          waiter.resolve(frame);
        } else {
          frame.close();
        }
      },
      error(err) {
        handle.decoderError = err;
        for (const w of handle.waiters.values()) w.reject(err);
        handle.waiters.clear();
      },
    });
    dec.configure(track.config);
    handle.decoder = dec;
    return dec;
  }

  async function decodeSample(
    handle: SegmentHandle,
    track: ParsedTrack,
    targetIndex: number,
    signal?: AbortSignal,
  ): Promise<VideoFrame> {
    signal?.throwIfAborted();
    const clamped = Math.max(0, Math.min(track.samples.length - 1, targetIndex));
    if (clamped === handle.currentIndex && handle.lastFrame) return handle.lastFrame;
    const sequential = clamped === handle.currentIndex + 1
      && !handle.needsKey
      && handle.decoder !== null
      && handle.decoder.state === "configured"
      && !handle.decoderError;
    let startIdx = clamped;
    if (!sequential) {
      let keyIdx = clamped;
      while (keyIdx > 0 && !track.samples[keyIdx]?.isKey) keyIdx--;
      startIdx = keyIdx;
      const dec = ensureDecoder(handle, track);
      if (handle.currentIndex >= 0 || handle.needsKey) {
        try {
          dec.reset();
          dec.configure(track.config);
        } catch {
          closeHandle(handle);
          ensureDecoder(handle, track);
        }
      }
      handle.needsKey = false;
    }
    const dec = ensureDecoder(handle, track);
    const targetSample = track.samples[clamped]!;
    const targetTs = targetSample.timestampUs;
    const framePromise = new Promise<VideoFrame>((resolve, reject) => {
      const existing = handle.waiters.get(targetTs);
      if (existing) existing.reject(new DOMException("Superseded segment decode", "AbortError"));
      handle.waiters.set(targetTs, { resolve, reject });
    });
    for (let i = startIdx; i <= clamped; i++) {
      const s = track.samples[i]!;
      dec.decode(new EncodedVideoChunk({
        type: s.isKey ? "key" : "delta",
        timestamp: s.timestampUs,
        duration: s.durationUs,
        data: track.bytes.subarray(s.offset, s.offset + s.size),
      }));
    }
    let received: VideoFrame;
    const quickTimer = window.setTimeout(() => {
      if (handle.waiters.has(targetTs) && dec.state === "configured") {
        handle.needsKey = true;
        void dec.flush().catch(() => undefined);
      }
    }, 12);
    try {
      received = await deps.waitForFrame(framePromise, signal);
    } catch (err) {
      handle.waiters.delete(targetTs);
      if (!signal?.aborted) closeHandle(handle);
      throw err;
    } finally {
      clearTimeout(quickTimer);
    }
    if (handle.lastFrame && handle.lastFrame !== received) {
      try { handle.lastFrame.close(); } catch { /* ignore */ }
    }
    handle.lastFrame = received;
    handle.currentIndex = clamped;
    return received;
  }

  return {
    supported: typeof VideoDecoder === "function" && typeof EncodedVideoChunk === "function",
    prefetch(signature, url) {
      if (!this.supported || !signature || !url) return;
      if (!entries.has(signature)) getOrCreate(signature, url);
    },
    async present(signature, url, localFrame, density, signal) {
      if (!this.supported) return false;
      const handle = getOrCreate(signature, url);
      const track = await deps.waitForFrame(handle.trackPromise, signal);
      signal?.throwIfAborted();
      const op = handle.serial.then(() => decodeSample(handle, track, localFrame, signal));
      handle.serial = op.then(() => undefined, () => undefined);
      const videoFrame = await op;
      signal?.throwIfAborted();
      return deps.presentExternalFrame(videoFrame, density);
    },
    clear() {
      for (const handle of entries.values()) closeHandle(handle);
      entries.clear();
    },
  };
}
