import { randomUUID } from "node:crypto";
import { materializeHtmlProgram, type HtmlProgram } from "@hypit/html-program";
import type { HtmlFrameCapture, HtmlFrameExecutor, HtmlSourceFrames } from "@hypit/html-video";
import type { MediaResource } from "@hypit/media";
import { assertLocalAudioProgramExecutable, openLocalAudioProgramBuffer, type LocalAudioProgramBuffer,
  type LocalMediaToolchainOptions } from "@hypit/media-local";
import type { NleProject } from "@hypit/nle";
import { prepareNleCompilation, type NlePicturePlacementPart, type NleTransitionPictureEdgeRoom, type PreparedNleCompilation } from "@hypit/nle-delivery";
import { ProjectFileReads, type ProjectHost } from "@hypit/project";
import { compareExactTemporalValues, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import { programmeAudioFrames, programmeAudioSampleRate, type ProgrammePictureSample } from "./programme-transport.js";
import type { NleStudioProgrammeProjection, NleStudioTransitionPictureEdgeRoom, NleStudioTransitionPictureRoom } from "./protocol.js";
import { studioFramePosition, studioFrameTime } from "./timeline-time.js";

type Programme = {
  readonly key: string;
  readonly revision: number;
  readonly projection: NleStudioProgrammeProjection;
  readonly controller: AbortController;
  readonly snapshot: NleProject;
  readonly rate: TemporalRate;
  readonly files: ProjectFileReads;
  compilation?: Promise<PreparedNleCompilation>;
  inputsChanged?: boolean;
  program?: Promise<HtmlProgram>;
  readonly placementElements: Map<string, (NlePicturePlacementPart & { readonly element: string })[]>;
  audio?: ReturnType<PreparedNleCompilation["compileAudio"]> | null;
  audioBuffer?: LocalAudioProgramBuffer;
  sources?: Promise<HtmlSourceFrames>;
  rendered?: {
    capture?: Promise<HtmlFrameCapture>;
    tail: Promise<void>;
    readonly frames: Map<number, Uint8Array>;
    bytes: number;
  };
};

const renderedFrameCacheBytes = 16 * 1024 * 1024;

export function previewCanvas(source: { readonly width: number; readonly height: number }, maximumEdge = 960) {
  const scale = Math.min(1, maximumEdge / Math.max(source.width, source.height));
  const even = (value: number) => Math.max(2, Math.floor(value * scale / 2) * 2);
  return { width: even(source.width), height: even(source.height), background: "#15161b" };
}

function programmeDriver(generation: string, program: HtmlProgram, placements: Programme["placementElements"]) {
  const { width, height } = program.canvas;
  const nativeSources = program.videoSources.filter(source => source.streamIndex === 0
    && source.presentationStart.ticks === "0" && source.reconstruction === undefined
    && source.interpretation.rotationDegrees === 0
    && source.interpretation.sampleAspectRatio.denominator === source.interpretation.sampleAspectRatio.numerator
    && source.interpretation.picture.alphaMode === "opaque"
    && source.interpretation.picture.colorMatrix === "bt709"
    && source.interpretation.picture.colorRange === "limited"
    && ["video/mp4", "video/webm", "video/ogg"].includes(source.resource.mediaType)).map(source => source.id);
  const lookAhead = Math.ceil(2 * program.frameRate.numerator / program.frameRate.denominator);
  const samples: ProgrammePictureSample[] = [];
  for (const [item, parts] of placements) {
    const fit = parts.find(part => part.kind === "fit");
    if (fit?.kind === "fit") samples.push([item, { width: fit.sample.width, height: fit.sample.height }]);
  }
  return `<script>
(() => {
  const generation=${JSON.stringify(generation)};
  const options={nativeSources:${JSON.stringify(nativeSources)},lookAhead:${lookAhead},frameBase:'./source'};
  const root=document.getElementById('hypit-program');
  const player=window.__hypitFrameProgram;
  const placements=new Map(${JSON.stringify([...placements]).replace(/</g, "\\u003c")});
  const canDrawPicture=typeof globalThis.HTMLCanvasElement?.prototype.requestPaint==='function'
    &&typeof globalThis.CanvasRenderingContext2D?.prototype.drawElementImage==='function';
  let rendered;
  const drafted=new Map();
  const placementElements=new Map();
  for(const element of root.querySelectorAll('[data-hypit-element-id]')){
    placementElements.set(element.dataset.hypitElementId,element);
  }
  const draftPlacement=drafts=>{
    const next=new Map();
    let rasterChanged=false;
    const update=(element,property,value)=>{
      if(element.style.getPropertyValue(property)===value)return;
      if(element.closest('canvas[data-hypit-drawable]'))rasterChanged=true;
      element.style.setProperty(property,value);
    };
    const set=(element,property,value)=>{
      let properties=next.get(element);
      if(!properties){properties=new Set();next.set(element,properties);}
      properties.add(property);
      let original=drafted.get(element);
      if(!original){original=new Map();drafted.set(element,original);}
      if(!original.has(property))original.set(property,element.style.getPropertyValue(property));
      update(element,property,value);
    };
    const valid=rect=>rect&&[rect.x,rect.y,rect.width,rect.height].every(Number.isFinite)
      &&rect.width>0&&rect.height>0;
    for(const draft of rendered?[]:drafts){
      const frame=draft?.frame;
      const collapsed=frame&&(frame.width===0||frame.height===0);
      if(!(valid(frame)||collapsed)||!Array.isArray(draft.items)
        ||!Array.isArray(draft.placement)||draft.placement.length!==6||!draft.placement.every(Number.isFinite))continue;
      const {placement,items}=draft;
      for(const {item,content} of items)for(const part of placements.get(item)??[]){
        const element=placementElements.get(part.element);
        if(!element)continue;
        if(part.kind==='position'){
          set(element,'transform','matrix('+placement.join(',')+')');
          if(collapsed)set(element,'opacity','0');
        }else if(collapsed)continue;
        else if(part.kind==='bounds'){
          set(element,'width',frame.width+'px');
          set(element,'height',frame.height+'px');
        }else if(valid(content)){
          const sx=content.width/part.sample.width,sy=content.height/part.sample.height;
          const tx=content.x-part.sample.x*sx,ty=content.y-part.sample.y*sy;
          set(element,'transform','matrix('+sx+',0,0,'+sy+','+tx+','+ty+')');
        }
      }
    }
    for(const [element,original] of drafted){
      for(const [property,value] of original)if(!next.get(element)?.has(property)){
        update(element,property,value);
        original.delete(property);
      }
      if(original.size===0)drafted.delete(element);
    }
    return rasterChanged;
  };
  for(const element of [document.documentElement,document.body]){
    element.style.width='100%';element.style.height='100%';
  }
  root.style.cssText+=';width:${width}px;height:${height}px;transform-origin:0 0';
  const fit=()=>{
    const scale=Math.min(innerWidth/${width},innerHeight/${height});
    const x=(innerWidth-${width}*scale)/2,y=(innerHeight-${height}*scale)/2;
    root.style.transform='translate('+x+'px,'+y+'px) scale('+scale+')';
    if(rendered)rendered.style.transform=root.style.transform;
  };
  fit();addEventListener('resize',fit);
  async function presentHostFrame(frame,signal){
    const response=await fetch('./frame/'+frame+'.png',{signal});
    if(!response.ok){
      const issue=await response.json().catch(()=>undefined);
      throw new Error(typeof issue?.error==='string'?issue.error:'无法准备节目画面。');
    }
    const url=URL.createObjectURL(await response.blob());
    const image=new Image();
    try{
      image.src=url;
      await image.decode();
      signal.throwIfAborted();
      image.alt='';
      image.style.cssText='position:absolute;left:0;top:0;width:${width}px;height:${height}px;transform-origin:0 0';
      image.style.transform=root.style.transform;
      root.after(image);
      root.style.display='none';
      releaseHostFrame();
      rendered=image;
    }catch(error){URL.revokeObjectURL(url);throw error;}
  }
  function releaseHostFrame(){
    if(!rendered)return;
    URL.revokeObjectURL(rendered.src);
    rendered.remove();
    rendered=undefined;
  }
  let pending, active, pendingDraft, paintedFrame, sequence=0, reportedSamples=false;
  const report=value=>parent.postMessage({...value,generation},location.origin);
  async function presentLatest(){
    if(active)return;
    const request=pending;
    pending=undefined;
    const repaint=pendingDraft!==undefined&&draftPlacement(pendingDraft);
    pendingDraft=undefined;
    if(!request){
      if(!repaint||paintedFrame===undefined||rendered)return;
      const controller=new AbortController();
      active={controller};
      try {
        await player.repaintDrawablePictures(paintedFrame,AbortSignal.any([controller.signal,AbortSignal.timeout(2500)]));
      } catch {
        controller.abort();
      } finally {
        active=undefined;
        void presentLatest();
      }
      return;
    }
    const controller=new AbortController();
    active={controller,request};
    try{
      const frame=Math.max(0,Math.min(request.frame,${program.frameCount - 1}));
      const needsDrawablePicture=player.requiresDrawablePictureAt(frame);
      let painted=false;
      if(!needsDrawablePicture||canDrawPicture){
        const signal=needsDrawablePicture?AbortSignal.any([controller.signal,AbortSignal.timeout(2500)]):controller.signal;
        try{
          const present=request.kind==='programme-play'?player.playFrame:player.seekFrame;
          await present(frame,options,signal);
          painted=true;
        }catch(error){
          if(controller.signal.aborted)throw error;
        }
      }
      if(painted){
        releaseHostFrame();
        paintedFrame=frame;
      }
      else {
        paintedFrame=undefined;
        player.pausePlayback();
        await presentHostFrame(frame,controller.signal);
      }
      if(request.kind==='programme-seek'&&!controller.signal.aborted){
        report({kind:'programme-presented',sequence:request.sequence,frame,frameCount:player.frameCount,
          transport:request.transport,samples:reportedSamples?undefined:${JSON.stringify(samples).replace(/</g, "\\u003c")}});
        reportedSamples=true;
      }
    }catch(error){
      if(!controller.signal.aborted)report({kind:'programme-error',sequence:request.sequence,
        transport:request.transport,message:String(error.message??error)});
    }finally{
      active=undefined;
      void presentLatest();
    }
  }
  addEventListener('message',event=>{
    const request=event.data;
    if(event.source!==parent||event.origin!==location.origin||request?.generation!==generation)return;
    if(request.kind==='programme-placement-draft'){
      if(!Array.isArray(request.drafts))return;
      pendingDraft=request.drafts;
      void presentLatest();
      return;
    }
    if((request.kind!=='programme-seek'&&request.kind!=='programme-play')
      ||!Number.isSafeInteger(request.sequence)||request.sequence<=sequence
      ||!Number.isSafeInteger(request.frame))return;
    sequence=request.sequence;
    pending=request;
    if(request.kind==='programme-seek')player.pausePlayback();
    if(active&&(request.kind!=='programme-play'||active.request?.kind!=='programme-play'
      ||active.request.transport!==request.transport))active.controller.abort();
    void presentLatest();
  });
})();
</script>`;
}

/** One Studio session's Picture documents and their handoff to the browser. */
export class NleStudioProgramme {
  #current: Programme | undefined;
  #previous: Programme | undefined;
  #active: Programme | undefined;
  #revision = 0;
  #fileCheck: ReturnType<typeof setTimeout> | undefined;
  readonly #retiring = new Set<Promise<unknown>>();

  constructor(readonly host: ProjectHost, readonly documentPath: string, readonly executor: HtmlFrameExecutor,
    readonly mediaTools?: LocalMediaToolchainOptions, readonly onInputsChanged?: () => void) {}

  select(key: string, composition: string, snapshot: NleProject, rate: TemporalRate, projectRevision: number): NleStudioProgrammeProjection {
    if (this.#current?.key === key && !this.#current.inputsChanged) {
      if (this.#current.files.isCurrent()) return this.#current.projection;
      this.#current.inputsChanged = true;
      this.onInputsChanged?.();
    }
    this.#stopFileCheck();
    if (this.#current !== undefined && this.#current !== this.#active) {
      this.#retire(this.#previous);
      this.#previous = this.#current;
    }
    const generation = randomUUID();
    const projection = { generation, composition, projectRevision, document: `api/programme/${generation}/index.html` };
    this.#current = { key, revision: ++this.#revision, projection, snapshot, rate, controller: new AbortController(), files: new ProjectFileReads(this.host.files), placementElements: new Map() };
    return projection;
  }

  clear(): void {
    this.#stopFileCheck();
    for (const value of new Set([this.#current, this.#previous, this.#active])) this.#retire(value);
    this.#current = undefined;
    this.#previous = undefined;
    this.#active = undefined;
  }

  async close(): Promise<void> {
    this.clear();
    await Promise.allSettled(this.#retiring);
  }

  #retire(value: Programme | undefined): void {
    if (value === undefined) return;
    value.controller.abort();
    const closed = (async () => {
      await (value.program ?? value.compilation)?.catch(() => undefined);
      const [sources, capture] = await Promise.all([
        value.sources?.catch(() => undefined), value.rendered?.capture?.catch(() => undefined),
      ]);
      await Promise.all([sources?.close(), capture?.close(), value.audioBuffer?.close()]);
    })();
    this.#retiring.add(closed);
    void closed.finally(() => this.#retiring.delete(closed)).catch(() => undefined);
  }

  activate(generation: string): void {
    const next = [this.#current, this.#previous].find(value => value?.projection.generation === generation);
    if (next === undefined || next.revision <= (this.#active?.revision ?? 0)) return;
    this.#retire(this.#active);
    this.#active = next;
    if (this.#previous !== next) this.#retire(this.#previous);
    this.#previous = undefined;
  }

  #find(generation: string): Programme {
    const value = [this.#current, this.#previous, this.#active].find(entry => entry?.projection.generation === generation);
    if (value === undefined) throw new Error("Studio Programme preview is no longer available.");
    return value;
  }

  #stopFileCheck(): void {
    if (this.#fileCheck !== undefined) clearTimeout(this.#fileCheck);
    this.#fileCheck = undefined;
  }

  #watchInputs(value: Programme): void {
    if (this.#current !== value || value.controller.signal.aborted || this.onInputsChanged === undefined) return;
    this.#fileCheck = setTimeout(() => {
      this.#fileCheck = undefined;
      if (this.#current !== value) return;
      if (value.files.isCurrent()) this.#watchInputs(value);
      else {
        value.inputsChanged = true;
        this.onInputsChanged?.();
      }
    }, 1000);
    this.#fileCheck.unref();
  }

  #compile(value: Programme): Promise<PreparedNleCompilation> {
    const { snapshot, projection: { composition }, controller: { signal }, files } = value;
    return value.compilation ??= prepareNleCompilation({
      host: this.host, document: this.documentPath, snapshot, composition, signal, fileReads: files,
      measurePictures: this.executor.measurePictures?.bind(this.executor),
    }).finally(() => this.#watchInputs(value));
  }

  async layoutAt(composition: string, item: string, at: ExactTemporalValue, generation?: string) {
    const value = generation === undefined
      ? this.#active?.projection.composition === composition ? this.#active : this.#current
      : this.#find(generation);
    if (value === undefined) return undefined;
    if (value.projection.composition !== composition) throw new Error("Studio Programme belongs to a different Composition.");
    const resolved = (await this.#compile(value)).layoutAt(item, at);
    return { ...resolved, item, composition, projectRevision: value.projection.projectRevision, generation: value.projection.generation };
  }

  #prepare(value: Programme): Promise<HtmlProgram> {
    const { snapshot, rate, projection: { composition }, controller: { signal } } = value;
    const canvas = previewCanvas(snapshot.compositions.find(entry => entry.id === composition)!.canvas);
    return value.program ??= this.#compile(value).then(compilation => {
      signal.throwIfAborted();
      value.audio = compilation.compileAudio({ sampleRate: programmeAudioSampleRate, channels: 2 }) ?? null;
      if (value.audio !== null && this.mediaTools !== undefined) assertLocalAudioProgramExecutable(value.audio);
      return compilation.compilePicture({ frameRate: rate, canvas, onItemPlacement(part, element) {
        const entry = { ...part, element };
        const elements = value.placementElements.get(part.item);
        if (elements === undefined) value.placementElements.set(part.item, [entry]);
        else elements.push(entry);
      } });
    });
  }

  async transitionPictures(generation: string): Promise<NleStudioTransitionPictureRoom> {
    const value = this.#find(generation);
    const { transitionPictureRoom } = await this.#compile(value);
    value.controller.signal.throwIfAborted();
    const frame = (time: ExactTemporalValue) => studioFramePosition(time, value.rate);
    const projectEdge = ({ duration, roll }: NleTransitionPictureEdgeRoom): NleStudioTransitionPictureEdgeRoom => ({
      movingFrames: frame(duration),
      ...(roll === undefined ? {} : { roll: { minimumDeltaFrames: frame(roll.start), maximumDeltaFrames: frame(roll.end) } }),
    });
    return Object.fromEntries(Object.entries(transitionPictureRoom).map(([id, { incoming, outgoing }]) => [id, {
      ...(incoming === undefined ? {} : { incoming: projectEdge(incoming) }),
      ...(outgoing === undefined ? {} : { outgoing: projectEdge(outgoing) }),
    }]));
  }

  async document(generation: string): Promise<string> {
    const value = this.#find(generation);
    const program = await this.#prepare(value);
    value.controller.signal.throwIfAborted();
    const html = materializeHtmlProgram(program, (_resource, id) => `./assets/${encodeURIComponent(id)}`);
    const bodyEnd = html.lastIndexOf("</body>");
    return html.slice(0, bodyEnd) + programmeDriver(generation, program, value.placementElements) + html.slice(bodyEnd);
  }

  async resource(generation: string, id: string): Promise<MediaResource> {
    const value = this.#find(generation);
    const program = await this.#prepare(value);
    const artifact = program.artifacts.find(entry => entry.id === id && entry.usage.kind !== "never");
    if (artifact === undefined) throw new Error("Studio Programme resource is unavailable.");
    return artifact.resource;
  }

  async audioBuffer(generation: string, frame: number, requestSignal: AbortSignal): Promise<Uint8Array | undefined> {
    const value = this.#find(generation);
    const signal = AbortSignal.any([value.controller.signal, requestSignal]);
    const picture = await this.#prepare(value);
    signal.throwIfAborted();
    if (frame < 0 || frame >= picture.frameCount) throw new Error("Studio Programme audio frame is outside the Programme.");
    const compilation = await value.compilation!;
    if (value.audio === undefined || value.audio === null) return undefined;
    if (this.mediaTools === undefined) throw new Error("Studio Programme audio playback is unavailable.");
    const { rate } = value;
    const start = studioFrameTime(frame, rate);
    const desired = studioFrameTime(frame + programmeAudioFrames(rate.numerator / rate.denominator), rate);
    const end = compareExactTemporalValues(desired, compilation.duration) > 0 ? compilation.duration : desired;
    const buffer = value.audioBuffer ??= openLocalAudioProgramBuffer(value.audio, this.mediaTools);
    return await buffer.read({ start, end }, signal);
  }

  async sourceFrame(generation: string, source: string, frame: number, signal: AbortSignal): Promise<Uint8Array> {
    const value = this.#find(generation);
    const program = await this.#prepare(value);
    value.controller.signal.throwIfAborted();
    if (program.videoSources.find(entry => entry.id === source)?.sourceFrames[frame] == null) {
      throw new Error("Studio Programme source has no sample at this frame.");
    }
    const open = this.executor.openSourceFrames;
    if (open === undefined) throw new Error("Studio Programme exact source frames are unavailable.");
    const reader = await (value.sources ??= open.call(this.executor, program, value.controller.signal));
    return await reader.read(source, frame, signal);
  }

  async renderedFrame(generation: string, frame: number, requestSignal: AbortSignal): Promise<Uint8Array> {
    const value = this.#find(generation);
    const signal = AbortSignal.any([value.controller.signal, requestSignal]);
    const program = await this.#prepare(value);
    signal.throwIfAborted();
    if (!Number.isSafeInteger(frame) || frame < 0 || frame >= program.frameCount) {
      throw new Error("Studio Programme frame is outside the Programme.");
    }
    const rendered = value.rendered ??= { tail: Promise.resolve(), frames: new Map(), bytes: 0 };
    const task = rendered.tail.then(async () => {
      signal.throwIfAborted();
      const cached = rendered.frames.get(frame);
      if (cached !== undefined) {
        rendered.frames.delete(frame);
        rendered.frames.set(frame, cached);
        return cached;
      }
      const picture = { alpha: "opaque" as const, matte: program.canvas.background };
      let bytes: Uint8Array;
      if (this.executor.openCapture === undefined) {
        bytes = await this.executor.capture({ program, picture, frames: [frame] }, value.controller.signal);
      } else {
        const capture = await (rendered.capture ??= this.executor.openCapture({ program, picture }, value.controller.signal)
          .catch(error => { delete rendered.capture; throw error; }));
        signal.throwIfAborted();
        try {
          const [sample] = await capture.captureFrames([frame]);
          if (sample === undefined) throw new Error("Studio Programme renderer returned no frame.");
          bytes = sample;
        } catch (error) {
          delete rendered.capture;
          await capture.close().catch(() => undefined);
          throw error;
        }
      }
      if (bytes.byteLength <= renderedFrameCacheBytes) {
        rendered.frames.set(frame, bytes);
        rendered.bytes += bytes.byteLength;
        for (const [oldest, data] of rendered.frames) {
          if (rendered.bytes <= renderedFrameCacheBytes) break;
          rendered.frames.delete(oldest);
          rendered.bytes -= data.byteLength;
        }
      }
      return bytes;
    });
    rendered.tail = task.then(() => undefined, () => undefined);
    const bytes = await task;
    signal.throwIfAborted();
    return bytes;
  }
}
