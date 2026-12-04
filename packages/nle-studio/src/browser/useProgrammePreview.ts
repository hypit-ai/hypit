import type { NlePictureExtent } from "@hypit/nle";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { programmeAudioSampleRate } from "../programme-transport.js";
import type { NleStudioProgrammeProjection } from "../protocol.js";
import { playProgramme } from "./programme-playback.js";

type Mounted = {
  readonly element: HTMLIFrameElement;
  generation: string;
  revision: number;
  samples?: ReadonlyMap<string, NlePictureExtent>;
  sent?: { readonly frame: number; readonly sequence: number; readonly transport?: number };
};

export function useProgrammePreview(programme: NleStudioProgrammeProjection | undefined, frame: number, seeking: boolean, playback: {
  readonly from: number | undefined;
  readonly fps: number;
  readonly muted: boolean;
  readonly onFrame: (frame: number) => void;
  readonly onPresented?: (frame: number, at: number) => void;
  readonly onEnd: () => void;
  readonly onError: (message: string) => void;
}) {
  const [surface, setSurface] = useState<NleStudioProgrammeProjection>();
  const [installation, setInstallation] = useState(0);
  const [mountRevision, setMountRevision] = useState(0);
  const updating = useRef<string | undefined>(undefined);
  const [active, setActive] = useState<NleStudioProgrammeProjection>();
  const [presented, setPresented] = useState<{ generation: string; target: number; frame: number; frameCount: number }>();
  const [error, setError] = useState<{ generation: string; frame: number; message: string }>();
  const mounted = useRef(new Map<string, Mounted>());
  const sequence = useRef(0);
  const audio = useRef<{ context: AudioContext; output: GainNode }>(undefined);
  const running = useRef<{ generation: string; transport: number; stop: () => void }>(undefined);
  const callbacks = useRef(playback);
  callbacks.current = playback;
  const visible = active?.composition === programme?.composition ? active : undefined;
  const { from, fps, muted } = playback;
  const target = Math.max(0, Math.floor(from ?? frame));
  const current = useRef({ programme, visible, target, seeking });
  current.current = { programme, visible, target, seeking };

  const send = useCallback(() => {
    const { programme, target, seeking } = current.current;
    if (!programme || running.current?.generation === programme.generation) return;
    const { generation } = programme;
    const page = mounted.current.get(generation);
    if (!page || (!seeking && page.sent?.transport === undefined)
      || (page.sent?.frame === target && page.sent.transport === undefined)) return;
    const request = { frame: target, sequence: ++sequence.current };
    page.sent = request;
    page.element.contentWindow?.postMessage({ kind: "programme-seek", generation, ...request }, "*");
  }, []);

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin !== "null") return;
      const { programme, target, seeking } = current.current;
      const data = event.data;
      const shared = [...mounted.current.values()].find(page => page.element.contentWindow === event.source);
      if (data?.kind === "programme-installed" && shared !== undefined && data.generation === updating.current) {
        shared.generation = data.generation; shared.revision = data.revision; delete shared.sent;
        mounted.current.set(data.generation, shared);
        const request = { frame: current.current.target, sequence: ++sequence.current };
        shared.sent = request;
        shared.element.contentWindow?.postMessage({ kind: "programme-seek", generation: data.generation, ...request }, "*");
        return;
      }
      if (data?.kind === "programme-install-error" && shared !== undefined) {
        const failed = typeof data.target === "string" ? data.target : data.generation;
        if (updating.current !== undefined && failed !== undefined && failed !== updating.current) return;
        updating.current = undefined;
        const latest = current.current.programme;
        if (latest !== undefined && failed !== undefined && latest.generation !== failed) {
          setInstallation(value => value + 1);
          return;
        }
        mounted.current.clear(); setSurface(latest === undefined ? undefined : { ...latest, document: `${latest.document}?frame=${current.current.target}` }); setMountRevision(value => value + 1); setInstallation(value => value + 1);
        return;
      }
      if (data?.kind !== "programme-presented" && data?.kind !== "programme-error") return;
      if (data.generation === updating.current && shared !== undefined) {
        updating.current = undefined; setInstallation(value => value + 1);
      }
      const page = mounted.current.get(data.generation);
      if (!page?.sent || page.element.contentWindow !== event.source) return;
      if (data.kind === "programme-presented" && Array.isArray(data.samples)) {
        const samples = new Map<string, NlePictureExtent>();
        for (const entry of data.samples) {
          if (!Array.isArray(entry)) continue;
          const [item, extent] = entry;
          if (typeof item === "string" && extent && Number.isFinite(extent.width) && extent.width > 0
            && Number.isFinite(extent.height) && extent.height > 0) samples.set(item, extent);
        }
        page.samples = samples;
      }
      if (data.transport !== undefined) {
        if (data.kind === "programme-presented" && Number.isSafeInteger(data.frame)) {
          callbacks.current.onPresented?.(data.frame, performance.now());
        }
        const run = running.current;
        if (data.kind === "programme-error" && run !== undefined && run.generation === data.generation && run.transport === data.transport
          && typeof data.message === "string") {
          run.stop();
          callbacks.current.onError(data.message);
        }
        return;
      }
      if (page.sent.transport !== undefined || page.sent.sequence !== data.sequence) return;
      if (!seeking || programme === undefined || data.generation !== programme.generation || page.sent.frame !== target) {
        delete page.sent;
        return;
      }
      if (data.kind === "programme-error" && typeof data.message === "string") {
        setError({ generation: programme.generation, frame: target, message: data.message });
      } else if (data.kind === "programme-presented" && Number.isSafeInteger(data.frame) && Number.isSafeInteger(data.frameCount)) {
        setError(undefined);
        setPresented({ generation: programme.generation, target, frame: data.frame, frameCount: data.frameCount });
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [send]);

  const generation = programme?.generation;
  const visibleGeneration = visible?.generation;
  const ready = generation !== undefined && presented?.generation === generation && presented.target === target;
  useLayoutEffect(() => {
    if (programme === undefined) { setSurface(undefined); mounted.current.clear(); updating.current = undefined; }
    else if (surface === undefined || surface.composition !== programme.composition) {
      mounted.current.clear(); updating.current = undefined; setSurface({ ...programme, document: `${programme.document}?frame=${current.current.target}` });
    }
  }, [programme, surface]);
  useEffect(() => {
    if (programme === undefined || surface === undefined || programme.composition !== surface.composition || updating.current === programme.generation) return;
    const page = [...mounted.current.values()].find(value => value.element.isConnected);
    if (page === undefined || page.generation === programme.generation) return;
    updating.current = programme.generation;
    page.element.contentWindow?.postMessage({ kind: "programme-update", generation: programme.generation,
      frame: current.current.target, base: new URL("./", new URL(programme.document, location.href)).href }, "*");
  }, [programme, surface, installation]);
  useLayoutEffect(() => {
    if (ready) setActive(programme);
  }, [ready, programme]);
  useEffect(() => {
    for (const key of mounted.current.keys()) {
      const page = mounted.current.get(key)!;
      if (key !== visibleGeneration && key !== generation && key !== page.generation) mounted.current.delete(key);
    }
    if (generation === undefined) setActive(undefined);
    const pending = requestAnimationFrame(send);
    return () => cancelAnimationFrame(pending);
  }, [generation, visibleGeneration, target, seeking, from, send]);

  const sourceExtent = useCallback((item: string) => {
    const generation = current.current.visible?.generation;
    return generation === undefined ? undefined : mounted.current.get(generation)?.samples?.get(item);
  }, []);

  useEffect(() => {
    if (visibleGeneration === undefined || visible === undefined) return;
    void fetch(new URL("activate", new URL(visible.document, location.href)), { method: "POST" }).catch(() => undefined);
  }, [visibleGeneration, visible]);

  const unlockAudio = useCallback(() => {
    if (typeof AudioContext === "undefined") return;
    if (audio.current === undefined) {
      const context = new AudioContext({ sampleRate: programmeAudioSampleRate });
      const output = context.createGain();
      output.connect(context.destination);
      audio.current = { context, output };
    }
    const { context, output } = audio.current;
    output.gain.value = callbacks.current.muted ? 0 : 1;
    void context.resume().catch(() => undefined);
  }, []);

  useEffect(() => {
    const value = audio.current;
    if (value !== undefined) value.output.gain.setTargetAtTime(muted ? 0 : 1, value.context.currentTime, 0.005);
  }, [muted]);

  useEffect(() => () => { void audio.current?.context.close().catch(() => undefined); }, []);

  const document = programme?.document;
  const start = ready ? presented.frame : undefined;
  const end = ready ? presented.frameCount : undefined;
  useEffect(() => {
    if (from === undefined || start === undefined || end === undefined || generation === undefined || document === undefined) return;
    const page = mounted.current.get(generation);
    if (page === undefined) return;
    const transport = ++sequence.current;
    const stop = playProgramme({ document, start, end, fps, audio: audio.current,
      present(frame, advancing) {
        const request = { frame, sequence: ++sequence.current, transport };
        page.sent = request;
        page.element.contentWindow?.postMessage({ kind: advancing ? "programme-play" : "programme-seek",
          generation, ...request }, "*");
        callbacks.current.onFrame(frame);
      },
      finish: () => callbacks.current.onEnd(),
      fail: error => callbacks.current.onError(error instanceof Error ? error.message : String(error)),
    });
    running.current = { generation, transport, stop };
    return () => {
      running.current = undefined;
      stop();
    };
  }, [document, generation, from, start, end, fps]);

  const loaded = (entry: NleStudioProgrammeProjection, element: HTMLIFrameElement) => {
    mounted.current.set(entry.generation, { element, generation: entry.generation, revision: 0 });
    setInstallation(value => value + 1);
    send();
  };

  const waiting = seeking && generation !== undefined && !ready;
  useEffect(() => {
    if (!waiting || generation === undefined) return;
    const timer = window.setTimeout(() => setError({ generation, frame: target, message: "预览画面准备超时。" }), 15_000);
    return () => window.clearTimeout(timer);
  }, [waiting, generation, target]);

  const failure = error?.generation === generation && error?.frame === target ? error.message : undefined;
  return {
    visible, loaded, unlockAudio, failure, sourceExtent,
    mountRevision,
    documents: surface === undefined ? [] : [surface],
  };
}
