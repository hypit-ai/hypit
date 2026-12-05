import { statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { HtmlProgramMaterializer, htmlProgramDocument, diffHtmlProgramState, type HtmlProgramState, type HtmlProgram } from "@hypit/html-program";
import type { HtmlFrameExecutor, HtmlSourceFrames, HtmlPictureMeasurements } from "@hypit/html-video";
import type { MediaProxyProfile, MediaResource } from "@hypit/media";
import { assertLocalAudioProgramExecutable, openLocalAudioProgramBuffer, type LocalAudioProgramBuffer,
  type LocalMediaToolchainOptions } from "@hypit/media-local";
import { indexNleProject, nleCompositionDuration, type NleProject } from "@hypit/nle";
import { NleCompilationCache, prepareNleCompilation, prepareNleCompositionAudio, type NlePicturePlacementPart, type NleTransitionPictureEdgeRoom, type PreparedNleCompilation } from "@hypit/nle-delivery";
import { ProjectFileReads, type ProjectHost } from "@hypit/project";
import { compareExactTemporalValues, exactTemporalFrameCount, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import { nleStudioPreviewTierScale, programmeAudioFrames, programmeAudioSampleRate, programmePictureFrames, programmePictureWindowLimit, type NleStudioPreviewTier, type ProgrammePictureSample } from "./programme-transport.js";
import type { NleStudioProgrammeProjection, NleStudioTransitionPictureEdgeRoom, NleStudioTransitionPictureRoom } from "./protocol.js";
import { studioFramePosition, studioFrameTime } from "./timeline-time.js";

type PictureWindow = {
  readonly key: string;
  readonly start: number;
  readonly end: number;
  readonly frameCount: number;
  readonly controller: AbortController;
  readonly placementElements: Map<string, (NlePicturePlacementPart & { readonly element: string })[]>;
  program?: Promise<HtmlProgram>;
  state?: Promise<HtmlProgramState>;
  sources?: Promise<HtmlSourceFrames>;
};

type Programme = {
  readonly key: string;
  readonly revision: number;
  projection: NleStudioProgrammeProjection;
  readonly controller: AbortController;
  readonly snapshot: NleProject;
  readonly rate: TemporalRate;
  tier: NleStudioPreviewTier;
  readonly files: ProjectFileReads;
  readonly windows: Map<string, PictureWindow>;
  readonly usedMedia: Set<string>;
  readonly resolvedMedia: Map<string, string>;
  compilation?: Promise<PreparedNleCompilation>;
  inputsChanged?: boolean;
};

type SharedAudio = {
  readonly signature: string;
  readonly files: ProjectFileReads;
  readonly controller: AbortController;
  readonly audio: ReturnType<typeof prepareNleCompositionAudio>;
  buffer?: LocalAudioProgramBuffer;
};

const programmeRecentLimit = 8;

function audioSignature(project: NleProject, compositionId: string, rate: TemporalRate): string {
  const seen = new Set<string>();
  const visit = (id: string): unknown => {
    if (seen.has(id)) return id;
    seen.add(id);
    const composition = project.compositions.find(entry => entry.id === id);
    if (composition === undefined) return null;
    const tracks = composition.tracks.flatMap(track => {
      if (!track.audioEnabled) return [];
      const items = track.items.flatMap<unknown>(item => {
        if (!item.enabled || item.kind === "adjust" || item.audio === undefined) return [];
        const processes = (item.audio.processes ?? []).filter(p => p.enabled).map(p => ({
          id: p.id, operator: p.operator, parameters: p.parameters, parameterRefs: p.parameterRefs,
          media: p.media, activeRange: p.activeRange, controlTime: p.controlTime,
        }));
        return [{
          kind: "present", id: item.id, source: item.source, start: item.start, duration: item.duration,
          sourceTime: item.sourceTime,
          ...(item.source === "media" ? { asset: item.asset } : {}),
          ...(item.source === "composition" ? { sourceWindow: item.sourceWindow, child: visit(item.composition) } : {}),
          bus: item.audio.bus,
          processes,
        }];
      });
      return items.length === 0 ? [] : [{ id: track.id, kind: track.kind, audioBus: track.audioBus, items }];
    });
    const audioTransitions = composition.transitions.filter(t => t.medium === "audio");
    return { id, duration: nleCompositionDuration(project, composition), tracks, audioBuses: composition.audioBuses, audioTransitions };
  };
  const operatorRecords = (project.parameterRecords ?? []).filter(r => r.target === "operator");
  return JSON.stringify([rate, operatorRecords, visit(compositionId)]);
}

/**
 * Scale a Composition canvas by a fixed monitor output tier: full is the Composition
 * canvas, half and quarter are exact fractions of it. Display scaling is the monitor's
 * job, so the tier never depends on how large the monitor happens to be. Delivery never
 * uses this.
 */
export function previewCanvas(source: { readonly width: number; readonly height: number },
  tier: NleStudioPreviewTier = "full") {
  return previewCanvasAtScale(source, nleStudioPreviewTierScale[tier]);
}

/** Scale a Composition canvas so its longest edge does not exceed the given extent. */
export function previewCanvasExtent(source: { readonly width: number; readonly height: number }, maximumEdge: number) {
  return previewCanvasAtScale(source, Math.min(1, maximumEdge / Math.max(source.width, source.height)));
}

function previewCanvasAtScale(source: { readonly width: number; readonly height: number }, scale: number) {
  const even = (value: number) => Math.max(2, Math.floor(value / 2) * 2);
  const maxWidth = even(source.width);
  const maxHeight = even(source.height);
  const boundedScale = Math.min(1, Math.max(0, scale));
  return {
    width: Math.min(maxWidth, even(source.width * boundedScale)),
    height: Math.min(maxHeight, even(source.height * boundedScale)),
    background: "#15161b",
  };
}

/** Preview Media never displays larger than the Composition canvas, so the canvas is the proxy profile. */
function previewMediaProfile(canvas: { readonly width: number; readonly height: number }): MediaProxyProfile {
  return { id: `preview-${canvas.width}x${canvas.height}`, maxWidth: canvas.width, maxHeight: canvas.height };
}

type SourceRendition = { readonly url?: string; readonly native: boolean };
type ResolvedRenditions = {
  readonly nativeSources: readonly string[];
  readonly sourceRenditions: Readonly<Record<string, SourceRendition>>;
};

function isNativeVideoInterpretation(input: {
  readonly streamIndex: number;
  readonly presentationStart: ExactTemporalValue;
  readonly reconstruction?: unknown;
  readonly resource: MediaResource;
  readonly interpretation: {
    readonly rotationDegrees: number;
    readonly sampleAspectRatio: { readonly numerator: number; readonly denominator: number };
    readonly picture: { readonly alphaMode: string; readonly colorMatrix: string; readonly colorRange: string };
  };
}): boolean {
  return input.streamIndex === 0
    && input.presentationStart.ticks === "0" && input.reconstruction === undefined
    && input.interpretation.rotationDegrees === 0
    && input.interpretation.sampleAspectRatio.denominator === input.interpretation.sampleAspectRatio.numerator
    && input.interpretation.picture.alphaMode === "opaque"
    && input.interpretation.picture.colorMatrix === "bt709"
    && input.interpretation.picture.colorRange === "limited"
    && ["video/mp4", "video/webm", "video/ogg"].includes(input.resource.mediaType);
}

function programmePresentation(program: HtmlProgram, window: PictureWindow, tier: NleStudioPreviewTier, renditions: ResolvedRenditions) {
  const placements = window.placementElements;
  const { width, height } = program.canvas;
  const lookAhead = programmePictureFrames(program.frameRate.numerator / program.frameRate.denominator);
  const samples: ProgrammePictureSample[] = [];
  for (const [item, parts] of placements) {
    const fit = parts.find(part => part.kind === "fit");
    if (fit?.kind === "fit") samples.push([item, { width: fit.sample.width, height: fit.sample.height }]);
  }
  return {
    width, height,
    density: nleStudioPreviewTierScale[tier],
    nativeSources: renditions.nativeSources,
    sourceRenditions: renditions.sourceRenditions,
    lookAhead, samples, window: window.key, start: window.start, end: window.end, frameCount: window.frameCount,
  };
}

function programmeDriver(generation: string, program: HtmlProgram, window: PictureWindow, tier: NleStudioPreviewTier, renditions: ResolvedRenditions) {
  const { width, height, density, nativeSources, sourceRenditions, lookAhead, samples } = programmePresentation(program, window, tier, renditions);
  return `<script>
(() => {
  let generation=${JSON.stringify(generation)};
  let base='./',coverage=${JSON.stringify({ key: window.key, start: window.start, end: window.end, frameCount: window.frameCount })};
  let options={density:${density},nativeSources:${JSON.stringify(nativeSources)},sourceRenditions:${JSON.stringify(sourceRenditions)},lookAhead:${lookAhead},frameBase:'./windows/'+coverage.key+'/source'};
  let width=${width},height=${height},samples=${JSON.stringify(samples).replaceAll('<', '\\u003c')};
  const root=document.getElementById('hypit-program');
  const player=window.__hypitFrameProgram;
  for(const element of [document.documentElement,document.body]){
    element.style.width='100%';element.style.height='100%';
  }
  root.style.cssText+=';width:${width}px;height:${height}px;transform-origin:0 0';
  const fit=()=>{
    const scale=Math.min(innerWidth/width,innerHeight/height);
    const x=(innerWidth-width*scale)/2,y=(innerHeight-height*scale)/2;
    root.style.transform='translate('+x+'px,'+y+'px) scale('+scale+')';
  };
  fit();addEventListener('resize',fit);
  let pending, active, pendingUpdate, sequence=0, reportedSamples=false, prefetched, prefetchController, lastPresentedFrame, lastWasPlaying=false;
  const report=value=>parent.postMessage({...value,generation},location.origin);
  let installationConfirmed=false;
  async function confirmInstallation(signal){
    if(installationConfirmed)return;
    const response=await fetch(base+'installed?window='+encodeURIComponent(coverage.key),{method:'POST',signal});
    if(!response.ok){const issue=await response.json().catch(()=>undefined);throw new Error(issue?.error??'无法确认预览窗口。');}
    installationConfirmed=true;
  }
  async function install(target,targetBase,frame,signal){
    const query=new URLSearchParams({base:generation,revision:String(player.revision),window:coverage.key,frame:String(frame)});
    const response=await fetch(targetBase+'update.json?'+query,{signal});
    if(!response.ok){const issue=await response.json().catch(()=>undefined);throw new Error(issue?.error??'无法准备预览窗口。');}
    const next=await response.json();signal.throwIfAborted();
    if(target!==generation)player.pausePlayback();
    player.update(next.update);
    generation=next.generation;base=targetBase;
    const presentation=next.presentation;
    width=presentation.width;height=presentation.height;samples=presentation.samples;
    coverage={key:presentation.window,start:presentation.start,end:presentation.end,frameCount:presentation.frameCount};
    options={density:presentation.density??options.density,nativeSources:presentation.nativeSources,sourceRenditions:presentation.sourceRenditions??{},lookAhead:presentation.lookAhead,frameBase:base+'windows/'+coverage.key+'/source'};
    reportedSamples=false;
    prefetchController?.abort();prefetched=undefined;
    root.style.width=width+'px';root.style.height=height+'px';fit();
    installationConfirmed=false;await confirmInstallation(signal);
  }
  async function refreshRenditions(){
    try{
      const response=await fetch(base+'renditions.json?window='+encodeURIComponent(coverage.key));
      if(!response.ok)return;
      const next=await response.json();
      options={...options,nativeSources:next.nativeSources??options.nativeSources,sourceRenditions:next.sourceRenditions??options.sourceRenditions};
    }catch{}
  }
  async function presentLatest(){
    if(active)return;
    if(pendingUpdate){
      const next=pendingUpdate;pendingUpdate=undefined;
      const controller=new AbortController();active={controller};
      try{
        await confirmInstallation(controller.signal);
        await install(next.generation,next.base,next.frame,controller.signal);
        report({kind:'programme-installed',revision:player.revision});
      }catch(error){if(!controller.signal.aborted)report({kind:'programme-install-error',target:next.generation,message:String(error.message??error)});}
      finally{active=undefined;}
    }
    const request=pending;pending=undefined;
    if(!request){if(pendingUpdate)void presentLatest();return;}
    const controller=new AbortController();active={controller,request};
    try{
      await confirmInstallation(controller.signal);
      const frame=Math.max(0,Math.min(request.frame,coverage.frameCount-1));
      if(frame<coverage.start||frame>=coverage.end)await install(generation,base,frame,controller.signal);
      const localFrame=frame-coverage.start;
      const present=request.kind==='programme-play'?player.playFrame:player.seekFrame;
      lastWasPlaying=request.kind==='programme-play';
      await present(localFrame,options,controller.signal);
      lastPresentedFrame=frame;
      if(request.kind==='programme-seek'&&!controller.signal.aborted&&!request.internal){
        report({kind:'programme-presented',sequence:request.sequence,frame,frameCount:coverage.frameCount,
          transport:request.transport,samples:reportedSamples?undefined:samples});reportedSamples=true;
      }
      if(request.kind==='programme-play'&&!controller.signal.aborted){
        report({kind:'programme-presented',sequence:request.sequence,frame,frameCount:coverage.frameCount,
          transport:request.transport});
      }
      if(request.kind==='programme-play'&&coverage.end<coverage.frameCount&&frame>=coverage.end-Math.ceil(options.lookAhead/2)&&prefetched!==coverage.end){
        prefetched=coverage.end;prefetchController=new AbortController();
        const target=prefetched;
        void fetch(base+'prepare-window?frame='+target,{signal:prefetchController.signal}).then(response=>{
          if(!response.ok&&prefetched===target)prefetched=undefined;
        }).catch(()=>{if(prefetched===target)prefetched=undefined;});
      }
    }catch(error){
      if(!controller.signal.aborted&&!request.internal)report({kind:'programme-error',sequence:request.sequence,
        transport:request.transport,message:String(error.message??error)});
    }finally{active=undefined;void presentLatest();}
  }
  addEventListener('message',event=>{
    const request=event.data;
    if(event.source!==parent||event.origin!==location.origin)return;
    if(request?.kind==='programme-update'){
      pendingUpdate=request;pending=undefined;
      if(active)active.controller.abort();
      void presentLatest();return;
    }
    if(request?.kind==='programme-density'&&request.generation===generation&&typeof request.density==='number'&&request.density>0){
      if(options.density===request.density)return;
      options={...options,density:request.density};
      if(!lastWasPlaying&&lastPresentedFrame!==undefined&&!pending&&!active){
        pending={kind:'programme-seek',generation,frame:lastPresentedFrame,sequence,internal:true};
        void presentLatest();
      }
      return;
    }
    if(request?.kind==='programme-renditions'&&request.generation===generation){
      void refreshRenditions();
      return;
    }
    if(request?.generation!==generation)return;
    if((request.kind!=='programme-seek'&&request.kind!=='programme-play')
      ||!Number.isSafeInteger(request.sequence)||request.sequence<=sequence
      ||!Number.isSafeInteger(request.frame))return;
    sequence=request.sequence;pending=request;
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
  readonly #recent = new Map<string, Programme>();
  #active: Programme | undefined;
  #installed: Programme | undefined;
  #installing: Programme | undefined;
  #installedWindow: PictureWindow | undefined;
  #installingWindow: PictureWindow | undefined;
  readonly #pendingInstallations = new Map<PictureWindow, Programme>();
  #sharedAudio: SharedAudio | undefined;
  readonly #resources = new Map<string, { resource: MediaResource; owners: Set<PictureWindow> }>();
  #revision = 0;
  readonly #compilationCache = new NleCompilationCache();
  #materializer = new HtmlProgramMaterializer();
  #measurements: Promise<HtmlPictureMeasurements> | undefined;
  #fileCheck: ReturnType<typeof setTimeout> | undefined;
  readonly #retiring = new Set<Promise<unknown>>();

  constructor(readonly host: ProjectHost, readonly documentPath: string, readonly executor: HtmlFrameExecutor,
    readonly mediaTools?: LocalMediaToolchainOptions, readonly onInputsChanged?: () => void,
    readonly onProxyReady?: () => void) {
    this.#unsubscribeProxies = host.media.proxies?.subscribe(change => {
      this.#scheduleProxyRefresh(change.reference, change.profile);
    });
  }

  get compilationCache(): NleCompilationCache {
    return this.#compilationCache;
  }

  get measurePictures(): NonNullable<HtmlFrameExecutor["measurePictures"]> {
    return this.#measurePictures;
  }

  #proxyRefresh: ReturnType<typeof setTimeout> | undefined;
  readonly #proxyChanges = new Map<string, {
    readonly reference: { readonly path: string };
    readonly profile: MediaProxyProfile;
  }>();

  /** Coalesce finished proxies into one low-priority re-read of the Media the current compilation uses. */
  #scheduleProxyRefresh(reference: { readonly path: string }, profile: MediaProxyProfile): void {
    this.#proxyChanges.set(`${reference.path}\u0000${profile.id}`, { reference, profile });
    if (this.#proxyRefresh !== undefined) return;
    this.#proxyRefresh = setTimeout(() => {
      this.#proxyRefresh = undefined;
      const changes = [...this.#proxyChanges.values()];
      this.#proxyChanges.clear();
      this.#refreshProxies(changes);
    }, 400);
    this.#proxyRefresh.unref();
  }

  #refreshProxies(changes: readonly {
    readonly reference: { readonly path: string };
    readonly profile: MediaProxyProfile;
  }[]): void {
    const value = this.#current;
    const proxies = this.host.media.proxies;
    if (value === undefined || proxies === undefined) return;
    const composition = value.snapshot.compositions.find(entry => entry.id === value.projection.composition);
    if (composition === undefined) return;
    const expectedProfile = previewMediaProfile(composition.canvas);
    let changed = false;
    for (const change of changes) {
      if (change.profile.id !== expectedProfile.id
        || change.profile.maxWidth !== expectedProfile.maxWidth
        || change.profile.maxHeight !== expectedProfile.maxHeight) continue;
      if (!value.usedMedia.has(change.reference.path)) continue;
      const observation = proxies.observe(change.reference, change.profile);
      if (observation.state !== "ready") continue;
      if (value.resolvedMedia.get(change.reference.path) === observation.media.resource.address) continue;
      changed = true;
    }
    if (!changed) return;
    this.#proxyGeneration += 1;
    (this.onProxyReady ?? this.onInputsChanged)?.();
  }

  #proxyGeneration = 0;
  readonly #unsubscribeProxies: (() => void) | undefined;

  /** Bumped whenever a preview proxy becomes readable, so video samplers can upgrade renditions in-place. */
  get proxyGeneration(): number {
    return this.#proxyGeneration;
  }

  #leaseResource(window: PictureWindow, resource: MediaResource): string {
    const info = statSync(resource.address);
    const key = createHash("sha256").update(JSON.stringify([resource, info.dev, info.ino, info.mtimeMs, info.ctimeMs])).digest("hex");
    const entry = this.#resources.get(key) ?? { resource, owners: new Set<PictureWindow>() };
    entry.owners.add(window);
    this.#resources.set(key, entry);
    return `../../programme-assets/${key}`;
  }

  async #resolveRenditions(value: Programme, program: HtmlProgram, window: PictureWindow): Promise<ResolvedRenditions> {
    const proxies = this.host.media.proxies;
    const composition = value.snapshot.compositions.find(entry => entry.id === value.projection.composition);
    const profile = composition === undefined ? undefined : previewMediaProfile(composition.canvas);
    const nativeSources: string[] = [];
    const sourceRenditions: Record<string, SourceRendition> = {};
    for (const source of program.videoSources) {
      let native = isNativeVideoInterpretation(source);
      let url: string | undefined;
      if (proxies !== undefined && profile !== undefined && source.assetPath !== undefined) {
        value.usedMedia.add(source.assetPath);
        try {
          const resolved = await proxies.resolve({ path: source.assetPath }, profile);
          value.resolvedMedia.set(source.assetPath, resolved.media.resource.address);
          if (resolved.state === "proxy" && resolved.media.interpretation.picture?.kind === "signal") {
            const pic = resolved.media.interpretation.picture;
            url = this.#leaseResource(window, resolved.media.resource);
            native = isNativeVideoInterpretation({
              streamIndex: pic.streamIndex,
              presentationStart: pic.presentationStart,
              reconstruction: source.reconstruction,
              resource: resolved.media.resource,
              interpretation: pic.interpretation,
            });
          }
        } catch {
          // Fall back cleanly to the accepted source rendition if proxy resolution fails.
        }
      }
      if (native) nativeSources.push(source.id);
      sourceRenditions[source.id] = url === undefined ? { native } : { url, native };
    }
    return { nativeSources, sourceRenditions };
  }

  #remember(value: Programme | undefined): void {
    if (value === undefined) return;
    const id = value.projection.generation;
    this.#recent.delete(id);
    this.#recent.set(id, value);
    while (this.#recent.size > programmeRecentLimit) {
      const oldest = [...this.#recent.values()].find(candidate => candidate !== this.#current
        && candidate !== this.#active && candidate !== this.#installed && candidate !== this.#installing
        && !this.#isPendingInstallation(candidate));
      if (oldest === undefined) break;
      this.#recent.delete(oldest.projection.generation);
      this.#retire(oldest);
    }
  }

  #isPendingInstallation(value: Programme): boolean {
    for (const candidate of this.#pendingInstallations.values()) {
      if (candidate === value) return true;
    }
    return false;
  }

  #trackPendingInstallation(value: Programme, window: PictureWindow): void {
    this.#pendingInstallations.delete(window);
    this.#pendingInstallations.set(window, value);
    while (this.#pendingInstallations.size > 8) {
      const oldestWindow = this.#pendingInstallations.keys().next().value!;
      this.#pendingInstallations.delete(oldestWindow);
    }
  }

  invalidateAudio(): void {
    this.#retireAudio(this.#sharedAudio);
    this.#sharedAudio = undefined;
  }

  #retireAudio(value: SharedAudio | undefined): void {
    if (value === undefined) return;
    value.controller.abort();
    const closed = (async () => {
      await Promise.allSettled([value.audio]);
      await value.buffer?.close();
    })();
    this.#retiring.add(closed);
    void closed.finally(() => this.#retiring.delete(closed)).catch(() => undefined);
  }

  select(key: string, composition: string, snapshot: NleProject, rate: TemporalRate, projectRevision: number,
    draft?: import("@hypit/nle/surface").NleDraftProjection, tier: NleStudioPreviewTier = "full"): NleStudioProgrammeProjection {
    if (this.#current?.key === key && !this.#current.inputsChanged) {
      if (this.#current.files.isCurrent()) {
        if (this.#current.tier !== tier || this.#current.projection.proxyGeneration !== this.#proxyGeneration) {
          this.#current.tier = tier;
          this.#current.projection = {
            ...this.#current.projection,
            tier,
            proxyGeneration: this.#proxyGeneration,
            contentRevision: ++this.#revision,
          };
        }
        return this.#current.projection;
      }
      this.#current.inputsChanged = true;
      this.onInputsChanged?.();
    }
    this.#stopFileCheck();
    if (this.#current !== undefined) this.#remember(this.#current);
    const generation = randomUUID();
    const projection: NleStudioProgrammeProjection = {
      generation, composition, projectRevision, contentRevision: ++this.#revision, tier,
      proxyGeneration: this.#proxyGeneration,
      ...(draft === undefined ? {} : { draft }), document: `api/programme/${generation}/index.html`,
    };
    this.#current = { key, revision: this.#revision, projection, snapshot, rate, tier,
      controller: new AbortController(), files: new ProjectFileReads(this.host.files), windows: new Map(),
      usedMedia: new Set(indexNleProject(snapshot).mediaAssetPaths()), resolvedMedia: new Map() };
    return projection;
  }

  clear(): void {
    this.#stopFileCheck();
    this.#compilationCache.clear();
    this.#materializer = new HtmlProgramMaterializer();
    this.invalidateAudio();
    const measurements = this.#measurements; this.#measurements = undefined;
    if (measurements !== undefined) {
      const closed = measurements.then(session => session.close());
      this.#retiring.add(closed);
      void closed.finally(() => this.#retiring.delete(closed)).catch(() => undefined);
    }
    const retiring = new Set([this.#current, ...this.#recent.values(), this.#active, this.#installed, this.#installing,
      ...this.#pendingInstallations.values()]);
    this.#installed = undefined; this.#installing = undefined;
    this.#installedWindow = undefined; this.#installingWindow = undefined;
    this.#pendingInstallations.clear();
    this.#recent.clear();
    for (const value of retiring) this.#retire(value);
    this.#resources.clear();
    this.#current = undefined;
    this.#active = undefined;
  }

  async close(): Promise<void> {
    this.#unsubscribeProxies?.();
    if (this.#proxyRefresh !== undefined) {
      clearTimeout(this.#proxyRefresh);
      this.#proxyRefresh = undefined;
    }
    this.#proxyChanges.clear();
    this.clear();
    await Promise.allSettled(this.#retiring);
  }

  #retire(value: Programme | undefined): void {
    if (value === undefined || value === this.#installed || value === this.#installing
      || value === this.#current || value === this.#active || this.#isPendingInstallation(value)) return;
    this.#recent.delete(value.projection.generation);
    value.controller.abort();
    const closed = (async () => {
      await Promise.allSettled([value.compilation]);
      await Promise.all([...value.windows.values()].map(window => this.#closeWindow(window)));
    })();
    this.#retiring.add(closed);
    void closed.finally(() => this.#retiring.delete(closed)).catch(() => undefined);
  }

  activate(generation: string): void {
    const next = this.#findOptional(generation);
    if (next === undefined || next.revision <= (this.#active?.revision ?? 0)) return;
    const previousActive = this.#active;
    this.#active = next;
    if (previousActive !== next) this.#retire(previousActive);
    for (const candidate of [...this.#recent.values()]) {
      if (candidate.revision < next.revision) this.#retire(candidate);
    }
  }

  #findOptional(generation: string): Programme | undefined {
    return [this.#current, this.#active, this.#installed, this.#installing].find(entry => entry?.projection.generation === generation)
      ?? this.#recent.get(generation);
  }

  #find(generation: string): Programme {
    const value = this.#findOptional(generation);
    if (value === undefined) throw new Error("Studio Programme preview is no longer available.");
    return value;
  }

  #stopFileCheck(): void {
    if (this.#fileCheck !== undefined) clearTimeout(this.#fileCheck);
    this.#fileCheck = undefined;
  }

  #watchInputs(value: Programme): void {
    if (this.#current !== value || value.controller.signal.aborted || this.onInputsChanged === undefined || this.#fileCheck !== undefined) return;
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

  readonly #measurePictures: NonNullable<HtmlFrameExecutor["measurePictures"]> = async (pictures, signal) => {
    signal?.throwIfAborted();
    if (this.executor.openMeasurements === undefined) {
      if (this.executor.measurePictures === undefined) throw new Error("Studio Picture measurement is unavailable.");
      return this.executor.measurePictures(pictures, signal);
    }
    const opening = this.#measurements ??= this.executor.openMeasurements();
    const session = await opening.catch(error => {
      if (this.#measurements === opening) this.#measurements = undefined;
      throw error;
    });
    return session.measure(pictures, signal);
  };

  #compile(value: Programme): Promise<PreparedNleCompilation> {
    if (value.compilation !== undefined) return value.compilation;
    const { snapshot, projection: { composition }, controller: { signal }, files } = value;
    const selected = snapshot.compositions.find(entry => entry.id === composition)!;
    const items = new Map(selected.tracks.flatMap(track => track.items.map(item => [item.id, item] as const)));
    const frames = [...new Set(selected.transitions.map(transition =>
      Math.max(0, Math.floor(studioFramePosition(items.get(transition.incoming)!.start, value.rate)))))].sort((a,b) => a-b);
    const pending = prepareNleCompilation({
      host: this.host, document: this.documentPath, snapshot, composition, signal, fileReads: files, pictureOnly: true, cache: this.#compilationCache,
      pictureDemand: { frameRate: value.rate, frames },
      measurePictures: this.#measurePictures,
    }).catch(error => {
      if (value.compilation === pending) delete value.compilation;
      throw error;
    }).finally(() => this.#watchInputs(value));
    value.compilation = pending;
    return pending;
  }

  #window(value: Programme, frame: number): PictureWindow {
    const composition = value.snapshot.compositions.find(c => c.id === value.projection.composition)!;
    const frameCount = exactTemporalFrameCount(nleCompositionDuration(value.snapshot, composition), value.rate);
    if (!Number.isSafeInteger(frame) || frame < 0 || frame > frameCount) throw new Error("Invalid Programme frame demand.");
    const size = programmePictureFrames(value.rate.numerator / value.rate.denominator);
    const start = Math.floor(Math.min(frame, frameCount - 1) / size) * size;
    const end = Math.min(frameCount, start + size), key = `${start}-${end}`;
    let window = value.windows.get(key);
    if (window === undefined) {
      window = { key, start, end, frameCount, controller: new AbortController(), placementElements: new Map() };
      value.windows.set(key, window);
    }
    // Retain the current, preceding and prefetched windows, with one slot for an in-flight handoff.
    value.windows.delete(key); value.windows.set(key, window);
    while (value.windows.size > programmePictureWindowLimit) {
      const oldest = [...value.windows].find(([, candidate]) => candidate !== this.#installedWindow
        && candidate !== this.#installingWindow && candidate !== window
        && !this.#pendingInstallations.has(candidate))?.[0];
      if (oldest === undefined) break;
      const retired = value.windows.get(oldest)!; value.windows.delete(oldest);
      const closing = this.#closeWindow(retired); this.#retiring.add(closing);
      void closing.finally(() => this.#retiring.delete(closing)).catch(() => undefined);
    }
    return window;
  }

  async #closeWindow(window: PictureWindow): Promise<void> {
    this.#pendingInstallations.delete(window);
    window.controller.abort();
    await Promise.allSettled([window.program, window.state]);
    await (await window.sources?.catch(() => undefined))?.close();
    for (const [key, entry] of this.#resources) {
      entry.owners.delete(window); if (entry.owners.size === 0) this.#resources.delete(key);
    }
  }

  #prepare(value: Programme, window: PictureWindow): Promise<HtmlProgram> {
    if (window.program !== undefined) return window.program;
    const { snapshot, rate, projection: { composition } } = value;
    const signal = AbortSignal.any([value.controller.signal, window.controller.signal]);
    // The endpoint sample closes playback velocity at the last presented frame. It is
    // preparation lookahead, not an additional frame in the window's visible coverage.
    const sampleEnd = Math.min(window.frameCount, window.end + 1);
    const frames = Array.from({ length: sampleEnd - window.start }, (_, index) => window.start + index);
    // Always compile against full Composition logical extent; preview tier scales sampling density at runtime.
    const canvas = previewCanvas(snapshot.compositions.find(entry => entry.id === composition)!.canvas, "full");
    const pending = prepareNleCompilation({
      host: this.host, document: this.documentPath, snapshot, composition, signal, fileReads: value.files,
      pictureOnly: true, pictureDemand: { frameRate: rate, frames }, cache: this.#compilationCache,
      measurePictures: this.#measurePictures,
    }).then(compilation => {
      signal.throwIfAborted();
      return compilation.compilePicture({ frameRate: rate, frames, canvas, onItemPlacement(part, element) {
        const elements = window.placementElements.get(part.item) ?? [];
        elements.push({ ...part, element }); window.placementElements.set(part.item, elements);
      } });
    }).catch(error => {
      if (window.program === pending) delete window.program;
      throw error;
    }).finally(() => this.#watchInputs(value));
    window.program = pending;
    return pending;
  }

  async prepareWindow(generation: string, frame: number): Promise<void> {
    const value = this.#find(generation);
    await this.#state(value, this.#window(value, frame));
  }

  async transitionPictures(generation: string): Promise<NleStudioTransitionPictureRoom> {
    const value = this.#find(generation);
    if (!value.snapshot.compositions.find(entry => entry.id === value.projection.composition)!.transitions.length) return {};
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

  async document(generation: string, frame = 0): Promise<string> {
    const value = this.#find(generation), window = this.#window(value, frame);
    this.#installing = value; this.#installingWindow = window;
    this.#trackPendingInstallation(value, window);
    const program = await this.#prepare(value, window);
    value.controller.signal.throwIfAborted();
    const [state, renditions] = await Promise.all([this.#state(value, window), this.#resolveRenditions(value, program, window)]);
    value.controller.signal.throwIfAborted();
    const html = htmlProgramDocument(state);
    const bodyEnd = html.lastIndexOf("</body>");
    return html.slice(0, bodyEnd) + programmeDriver(generation, program, window, value.tier, renditions) + html.slice(bodyEnd);
  }

  async renditions(generation: string, key: string): Promise<ResolvedRenditions> {
    const value = this.#find(generation);
    const window = value.windows.get(key);
    if (window === undefined) throw new Error("Requested preview window is no longer available.");
    const program = await this.#prepare(value, window);
    value.controller.signal.throwIfAborted();
    return await this.#resolveRenditions(value, program, window);
  }

  #state(value: Programme, window: PictureWindow): Promise<HtmlProgramState> {
    if (window.state !== undefined) return window.state;
    const pending = this.#prepare(value, window).then(program => this.#materializer.materialize(program, resource => {
      value.controller.signal.throwIfAborted();
      return this.#leaseResource(window, resource);
    })).catch(error => {
      if (window.state === pending) delete window.state;
      throw error;
    });
    window.state = pending;
    return pending;
  }

  async update(generation: string, base: string, revision: number, baseWindow: string, frame: number) {
    const value = this.#find(generation), previous = this.#find(base);
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid installed preview revision.");
    const abandoned = this.#installing;
    this.#installing = value;
    if (abandoned !== value && abandoned !== this.#active && abandoned !== this.#current) this.#retire(abandoned);
    const beforeWindow = previous.windows.get(baseWindow);
    if (beforeWindow === undefined) throw new Error("Installed preview window is no longer available.");
    this.#installedWindow = beforeWindow;
    const window = this.#window(value, frame);
    this.#installingWindow = window;
    this.#trackPendingInstallation(value, window);
    const [before, after, program] = await Promise.all([this.#state(previous, beforeWindow), this.#state(value, window), this.#prepare(value, window)]);
    const renditions = await this.#resolveRenditions(value, program, window);
    return { generation, update: diffHtmlProgramState(before, after, revision, revision + 1),
      presentation: programmePresentation(program, window, value.tier, renditions) };
  }

  installed(generation: string, key: string): void {
    const next = this.#find(generation), previous = this.#installed;
    const window = next.windows.get(key);
    if (window !== undefined && this.#installed === next && this.#installedWindow === window) return;
    const matchesPending = window !== undefined && this.#pendingInstallations.get(window) === next;
    const matchesInstalling = window !== undefined && this.#installing === next && this.#installingWindow === window;
    if (!matchesPending && !matchesInstalling) {
      throw new Error("Preview installation acknowledgement does not match the pending window.");
    }
    this.#pendingInstallations.delete(window);
    this.#installed = next; this.#installedWindow = window;
    if (matchesInstalling) {
      this.#installing = undefined; this.#installingWindow = undefined;
    }
    if (previous !== next && previous !== this.#active && previous !== this.#current) this.#retire(previous);
  }

  resourceByKey(key: string): MediaResource {
    const entry = this.#resources.get(key);
    if (entry === undefined) throw new Error("Preview resource is no longer leased.");
    return entry.resource;
  }

  async audioBuffer(generation: string, frame: number, requestSignal: AbortSignal): Promise<Uint8Array | undefined> {
    const value = this.#find(generation);
    const composition = value.snapshot.compositions.find(entry => entry.id === value.projection.composition)!;
    const duration = nleCompositionDuration(value.snapshot, composition);
    const signature = audioSignature(value.snapshot, value.projection.composition, value.rate);
    let shared = this.#sharedAudio;
    if (shared === undefined || shared.signature !== signature || !shared.files.isCurrent() || shared.controller.signal.aborted) {
      this.#retireAudio(shared);
      const files = new ProjectFileReads(this.host.files);
      const controller = new AbortController();
      const nextShared: SharedAudio = {
        signature,
        files,
        controller,
        audio: prepareNleCompositionAudio({
          host: this.host, document: this.documentPath, snapshot: value.snapshot, composition: value.projection.composition,
          fileReads: files, signal: controller.signal, profile: { sampleRate: programmeAudioSampleRate, channels: 2 },
        }).then(program => {
          if (program !== undefined && this.mediaTools !== undefined) assertLocalAudioProgramExecutable(program);
          return program;
        }).catch(error => {
          if (this.#sharedAudio === nextShared) this.#sharedAudio = undefined;
          throw error;
        }),
      };
      shared = nextShared;
      this.#sharedAudio = shared;
    }
    const signal = AbortSignal.any([value.controller.signal, shared.controller.signal, requestSignal]);
    signal.throwIfAborted();
    if (!Number.isSafeInteger(frame) || frame < 0 || frame >= exactTemporalFrameCount(duration, value.rate)) throw new Error("Studio Programme audio frame is outside the Programme.");
    const audio = await shared.audio;
    signal.throwIfAborted();
    if (audio === undefined) return undefined;
    if (this.mediaTools === undefined) throw new Error("Studio Programme audio playback is unavailable.");
    const { rate } = value;
    const start = studioFrameTime(frame, rate);
    const desired = studioFrameTime(frame + programmeAudioFrames(rate.numerator / rate.denominator), rate);
    const end = compareExactTemporalValues(desired, duration) > 0 ? duration : desired;
    const buffer = shared.buffer ??= openLocalAudioProgramBuffer(audio, this.mediaTools);
    return await buffer.read({ start, end }, signal);
  }

  async sourceFrame(generation: string, key: string, source: string, frame: number, signal: AbortSignal): Promise<Uint8Array> {
    const value = this.#find(generation);
    const window = value.windows.get(key);
    if (window === undefined) throw new Error("Requested preview window is no longer available.");
    signal = AbortSignal.any([signal, value.controller.signal, window.controller.signal]);
    const program = await this.#prepare(value, window);
    value.controller.signal.throwIfAborted();
    if (program.videoSources.find(entry => entry.id === source)?.sourceFrames[frame] == null) {
      throw new Error("Studio Programme source has no sample at this frame.");
    }
    const open = this.executor.openSourceFrames;
    if (open === undefined) throw new Error("Studio Programme exact source frames are unavailable.");
    let pendingSources = window.sources;
    if (pendingSources === undefined) {
      pendingSources = open.call(this.executor, program, AbortSignal.any([value.controller.signal, window.controller.signal]))
        .catch(error => {
          if (window.sources === pendingSources) delete window.sources;
          throw error;
        });
      window.sources = pendingSources;
    }
    const reader = await pendingSources;
    return await reader.read(source, frame, signal);
  }
}
