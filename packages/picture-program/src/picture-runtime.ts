import { createDisplaySurface } from "./browser/display-surface.js";
import { createWebCodecsExporter } from "./browser/webcodecs-exporter.js";
import { createWebCodecsVideoPool } from "./browser/webcodecs-video-pool.js";
import { pictureSpaceRuntime } from "./picture-space-runtime.js";
import { pictureCompositorRuntime } from "./picture-compositor-runtime.js";

export const htmlPictureRuntime = `
let entries=state.document.entries;
let setups=state.document.setups;
const setupFactories=new Map();
const prepareFactories=new Map();
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
let controlPlans=state.document.controlPlans;
let outputFrames=state.document.outputFrames;
const programmeFrameAt=index=>outputFrames===null?index:outputFrames[index];
const grainFrameAt=index=>Number(BigInt(programmeFrameAt(index))&0xffffffffn);
let sampleIndices=outputFrames===null?null:new Map(outputFrames.map((frame,index)=>[frame,index]));
let sourcePlans=state.sources;
const failures=[];
let rgbTransfers=state.document.transfers;
let lutTables=structuredClone(state.document.lutTables);
${pictureSpaceRuntime}
${pictureCompositorRuntime}
const seconds=value=>Number(value.ticks)*value.timeBase.numerator/value.timeBase.denominator;
let preparedSourceFrameBase;
let preparedSourceFrameFormat='png';
Object.defineProperty(window,'__hypitUsePreparedSourceFrames',{configurable:false,writable:false,value:(base,format)=>{if(typeof base!=='string'||base.length===0)throw new Error('Prepared Source Frame base is invalid.');preparedSourceFrameBase=base.replace(/\\\/$/u,'');preparedSourceFrameFormat=format==='rgba'?'rgba':'png';}});
const spans=element=>(element&&state.document.spans[element.id]||[]).map(span=>({start:span.startFrame,end:span.endFrameExclusive}));
let contributions=[...document.querySelectorAll('[data-hypit-element-id]')].map(element=>({element,spans:spans(element)}));
// Page-owned interval lookup; preserve declaration order for component callbacks.
function indexFrameWork(values){
  const build=items=>{
    if(!items.length)return null;
    const centers=items.map(item=>item.start+(item.end-item.start)/2).sort((a,b)=>a-b);
    const center=centers[Math.floor(centers.length/2)],left=[],right=[],overlaps=[];
    for(const item of items){if(item.end<=center)left.push(item);else if(item.start>center)right.push(item);else overlaps.push(item);}
    return {center,start:[...overlaps].sort((a,b)=>a.start-b.start),end:[...overlaps].sort((a,b)=>b.end-a.end),left:build(left),right:build(right)};
  };
  const root=build(values.flatMap((value,order)=>value.spans.map(span=>({...span,order,value}))));
  return frame=>{
    const found=new Map();
    const visit=node=>{
      if(!node)return;
      if(frame<node.center){for(const item of node.start){if(item.start>frame)break;found.set(item.order,item.value);}visit(node.left);}
      else{for(const item of node.end){if(item.end<=frame)break;found.set(item.order,item.value);}visit(node.right);}
    };
    visit(root);return [...found].sort((a,b)=>a[0]-b[0]).map(entry=>entry[1]);
  };
}
let contributionAt=indexFrameWork(contributions),visibleContributions=new Set();
for(const {element} of contributions)element.style.display='none';
const prepareRender=entry=>{
  const root=document.getElementById(entry.id);
  const lifetime=new AbortController(),releases=[];
  const dispose=()=>{lifetime.abort();for(const release of releases.splice(0)){try{release();}catch(error){failures.push(error);}}};
  try{
    const runtime={...entry};
    const context={
      signal:lifetime.signal,onDispose(release){if(typeof release!=="function")throw new Error("Invalid visual release.");releases.push(release);},
      resource:id=>entry.resources[id]
    };
    if(entry.kind==='canvas'){
      const canvas=root.querySelector('canvas')??root.appendChild(document.createElement('canvas'));
      const releaseCanvasContext=()=>{
        try{
          const maybeGl=canvas.getContext('webgl2')||canvas.getContext('webgl');
          maybeGl?.getExtension('WEBGL_lose_context')?.loseContext();
        }catch{}
        canvas.width=0;canvas.height=0;
      };
      releases.push(releaseCanvasContext);
      const canvasBaseContext={
        ...context,
        reference:entry.reference===undefined?undefined:Object.freeze({...entry.reference}),
        frameRate:state.frameRate.numerator/state.frameRate.denominator,
        input:name=>runtime.currentInputs?.get(name)??null,
        param:(name,frame,fallback)=>evalAnimatedParamOn(runtime,name,frame===undefined?(runtime.currentFrame??0):frame,fallback),
        paramTangent:(name,frame)=>evalAnimatedParamTangentOn(runtime,name,frame===undefined?(runtime.currentFrame??0):frame),
        controlPosition:(name,frame)=>{
          const indexInPlans=runtime.controls?.[name];
          const values=indexInPlans===undefined?undefined:controlPlans[indexInPlans];
          if(values===undefined)throw new Error('Undeclared Control '+name);
          const f=frame===undefined?(runtime.currentFrame??0):Math.floor(frame);
          const index=sampleIndices===null?Math.max(0,Math.min(values.length-1,f)):sampleIndices.get(f);
          return index===undefined?undefined:values[index]??undefined;
        },
      };
      const installCanvas=prepared=>{
        let setup=setupFactories.get(setups[entry.setup]);
        if(setup===undefined){setup=new Function('canvas','data','context',setups[entry.setup]);setupFactories.set(setups[entry.setup],setup);}
        const handle=setup(canvas,structuredClone(entry.data),Object.freeze({...canvasBaseContext,prepared}));
        let renderFn,seekFn;
        if(typeof handle==='function'){renderFn=handle;}
        else if(handle&&typeof handle==='object'&&typeof handle.render==='function'){
          renderFn=handle.render.bind(handle);
          if(typeof handle.seek==='function')seekFn=handle.seek.bind(handle);
          if(typeof handle.dispose==='function')releases.push(()=>handle.dispose());
        }else{
          throw new Error('Canvas visual setup must return a render function or { render, seek?, dispose? }.');
        }
        runtime.render=renderFn;
        runtime.seek=seekFn;
        runtime.ready=true;
        runtime.state='ready';
      };
      Object.assign(runtime,{root,canvas,dispose,ready:false,state:'preparing',lastTimeSec:undefined,lastKey:undefined});
      if(entry.prepare===undefined){
        installCanvas(undefined);
        runtime.readyPromise=Promise.resolve();
      }else{
        let prep=prepareFactories.get(setups[entry.prepare]);
        if(prep===undefined){prep=new AsyncFunction('data','context',setups[entry.prepare]);prepareFactories.set(setups[entry.prepare],prep);}
        runtime.readyPromise=Promise.resolve().then(()=>prep(structuredClone(entry.data),Object.freeze({...canvasBaseContext}))).then(prepared=>{
          if(lifetime.signal.aborted)return;
          installCanvas(prepared);
        },error=>{
          if(!lifetime.signal.aborted){runtime.state='failed';runtime.error=error;failures.push(error);}
          throw error;
        });
      }
      return runtime;
    }
    Object.defineProperties(context,{
      param:{value:(name,frame,fallback)=>evalAnimatedParamOn(runtime,name,frame===undefined?(runtime.currentFrame??0):frame,fallback)},
      paramTangent:{value:(name,frame)=>evalAnimatedParamTangentOn(runtime,name,frame===undefined?(runtime.currentFrame??0):frame)},
      ...(entry.sourceTimes===undefined?{
        reference:{value:entry.reference===undefined?undefined:Object.freeze({...entry.reference})},
        frameRate:{value:state.frameRate.numerator/state.frameRate.denominator},
        controlPosition:{value:(name,frame)=>{
          const indexInPlans=runtime.controls?.[name];
          const values=indexInPlans===undefined?undefined:controlPlans[indexInPlans];
          if(values===undefined)throw new Error('Undeclared Control '+name);
          const index=sampleIndices===null?Math.max(0,Math.min(values.length-1,Math.floor(frame))):sampleIndices.get(Math.floor(frame));
          return index===undefined?undefined:values[index]??undefined;
        }}
      }:{})
    });
    let setup=setupFactories.get(setups[entry.setup]);
    if(setup===undefined){setup=new Function('root','data','context',setups[entry.setup]);setupFactories.set(setups[entry.setup],setup);}
    const render=setup(root,structuredClone(entry.data),context);
    if(typeof render!=='function')throw new Error('HTML visual setup must return a render function.');
    return Object.assign(runtime,{root,render,dispose,ready:true,state:'ready',readyPromise:Promise.resolve()});
  }catch(error){
    dispose();
    failures.push(error);
    return undefined;
  }
};
function createVideo(plan){
  const element=document.querySelector('[data-hypit-video-source="'+plan.id+'"]');
  const image=document.createElement('img');
  image.crossOrigin='anonymous';
  image.dataset.hypitSourceFrameImage=plan.id;
  return {...plan,element,image,currentFrameSource:null};
}
let videos=sourcePlans.map(createVideo);
let videosById=new Map(videos.map(entry=>[entry.id,entry]));
const selected=(element,selection)=>{if(selection===undefined)return true;const values=spans(element.closest('[data-hypit-element-id]')||element);return values.some(left=>selection.some(right=>left.start<right.endFrameExclusive&&right.startFrame<left.end));};
const activate=selection=>{for(const element of document.querySelectorAll('[data-hypit-artifact-src]')){if(!selected(element,selection)||preparedSourceFrameBase!==undefined&&element.hasAttribute('data-hypit-video-source'))continue;element.src=element.dataset.hypitArtifactSrc;element.removeAttribute('data-hypit-artifact-src');}};
let captureSequentialMode=false;
async function drawSourceFrame(entry,frame,signal){
  signal.throwIfAborted();
  const sample=entry.frames[frame];
  if(sample==null){
    entry.currentFrameSource=null;
    if(entry.preparedObjectUrl){entry.image.removeAttribute('src');URL.revokeObjectURL(entry.preparedObjectUrl);entry.preparedObjectUrl=undefined;entry.preparedUrl=undefined;}
    return undefined;
  }
  const directUrl=entry.element?.dataset?.hypitArtifactSrc||entry.element?.getAttribute?.('src');
  if(videoPool.supported&&directUrl){
    const acquired=await videoPool.decodeAtTime(directUrl,seconds(sample.position),sample.side,entry.reconstruction??'sided',signal,entry.id,captureSequentialMode?'sequential':'scrub');
    if(acquired!==null){
      entry.currentFrameSource=acquired.frame;
      return ()=>{
        if(entry.currentFrameSource===acquired.frame)entry.currentFrameSource=null;
        acquired.release();
      };
    }
  }
  if(preparedSourceFrameBase===undefined){
    if(entry.element.hasAttribute('src'))await seekVideo(entry.element,seconds(sample.position),signal);
    entry.currentFrameSource=entry.element;
    return undefined;
  }
  const url=preparedSourceFrameBase+'/'+encodeURIComponent(entry.id)+'/'+frame+'.rgba';
  if(entry.preparedUrl===url&&entry.currentFrameSource&&entry.currentFrameSource.kind==='rgba'){
    return undefined;
  }
  const response=await fetch(url,{signal});
  if(!response.ok)throw new Error('Cannot prepare source frame '+entry.id+' at '+frame+'.');
  const width=Number(response.headers.get('x-hypit-width'));
  const height=Number(response.headers.get('x-hypit-height'));
  if(!Number.isSafeInteger(width)||width<=0||!Number.isSafeInteger(height)||height<=0){
    throw new Error('Prepared raw source frame '+entry.id+' at '+frame+' is missing dimensions.');
  }
  const pixels=new Uint8Array(await response.arrayBuffer());
  signal.throwIfAborted();
  if(pixels.byteLength!==width*height*4){
    throw new Error('Prepared raw source frame '+entry.id+' at '+frame+' byte length mismatch.');
  }
  entry.preparedUrl=url;
  entry.currentFrameSource={kind:'rgba',width,height,pixels};
  lastCaptureTierCUsed=true;
  return undefined;
}
let lastCaptureTierCUsed=false;
async function prepare(selection){
  const firstFrame=selection?.[0]?.startFrame??0;
  showFrame(firstFrame);
  activate(selection);
  const liveVideos=preparedSourceFrameBase===undefined?videos.filter(({element})=>element.hasAttribute('src')):[];
  await Promise.all([...document.images].filter(image=>image.hasAttribute('src')).map(image=>image.complete?Promise.resolve():image.decode()));
  await Promise.all(liveVideos.map(({element})=>element.readyState>=2?Promise.resolve():new Promise((resolve,reject)=>{
    const ready=()=>{if(element.readyState<2)return;cleanup();resolve()};
    const failed=()=>{cleanup();reject(new Error('Cannot decode '+element.src))};
    const cleanup=()=>{element.removeEventListener('loadeddata',ready);element.removeEventListener('error',failed)};
    element.addEventListener('loadeddata',ready);
    element.addEventListener('error',failed,{once:true});
  })));
  document.documentElement.getBoundingClientRect();
  await document.fonts.ready;
  for(const face of document.fonts)if(face.status==='error')throw new Error('Cannot load font '+face.family);
  if(selection===undefined||selection.length>0){
    const active=activeRenders(firstFrame);
    await Promise.all(active.filter(entry=>entry.kind==='canvas'&&!entry.ready).map(entry=>entry.readyPromise));
  }
  try{getCompositor().precompileShaders?.();}catch{}
  checkVisual();
}
const inFrame=(spans,frame)=>spans.some(span=>frame>=span.start&&frame<span.end);
function assertFrame(frame){
  if(!Number.isSafeInteger(frame)||frame<0||frame>=state.frameCount)throw new Error('HTML frame is outside Programme.');
}
function showFrame(frame){
  pictureGeometryFrame=frame;pictureSupport=new Map();
  document.getElementById('hypit-program').style.display='';
  const visible=new Set(contributionAt(frame));
  for(const contribution of visibleContributions)if(!visible.has(contribution))contribution.element.style.display='none';
  for(const contribution of visible)if(!visibleContributions.has(contribution))contribution.element.style.display='';
  visibleContributions=visible;
}
function readTime(value){Object.freeze(value.timeBase);return Object.freeze(value);}
function renderEntry(entry,frame){
  if(entry.kind==='canvas')return;
  entry.currentFrame=programmeFrameAt(frame);
  if(entry.sourceTimes===undefined){const value=entry.render(programmeFrameAt(frame));const geometry=pictureGeometry.get(entry.id);if(geometry?.geometry.kind==='effect'&&geometry.geometry.spatial==='render'){applySpatialState(geometry,value);pictureBounds(entry.id);}return;}
  const sourceTime=entry.sourceTimes[frame];
  if(sourceTime!==undefined)entry.render(readTime(sourceTime));
}
function waitForFrame(value,signal){
  return new Promise((resolve,reject)=>{
    if(!signal){Promise.resolve(value).then(resolve,reject);return;}
    const cleanup=()=>signal.removeEventListener('abort',abort);
    const abort=()=>{cleanup();reject(signal.reason);};
    Promise.resolve(value).then(result=>{cleanup();resolve(result);},error=>{cleanup();reject(error);});
    if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true});
  });
}
function frameEvents(frame,signal){
  const pending=[];
  window.dispatchEvent(new CustomEvent('hypit-frame',{detail:{frame:programmeFrameAt(frame),signal,waitUntil(value){pending.push(Promise.resolve(value));}}}));
  return pending;
}
function checkVisual(){
  if(failures.length)throw failures[0];
  if(window.__hypitHtmlVisualError)throw new Error(window.__hypitHtmlVisualError);
}

const rendersById=new Map();
let renderEntries=entries.map(entry=>({entry,spans:spans(document.getElementById(entry.id))}));
let renderAt=indexFrameWork(renderEntries);
function activeRenders(frame){
  const active=[];
  const activeCanvasIds=new Set();
  for(const {entry} of renderAt(frame)){
    if(!rendersById.has(entry.id))rendersById.set(entry.id,prepareRender(entry));
    const render=rendersById.get(entry.id);
    if(render){
      active.push(render);
      if(render.kind==='canvas'){
        activeCanvasIds.add(render.id);
        render.lastUsedFrame=frame;
      }
    }
  }
  // Keep browser WebGL context count bounded (Windows/macOS hard limit is ~8-16 contexts per page).
  let liveCanvasCount=0;
  for(const entry of rendersById.values())if(entry?.kind==='canvas')liveCanvasCount++;
  if(liveCanvasCount>4){
    const evictable=[...rendersById.entries()]
      .filter(([id,entry])=>entry?.kind==='canvas'&&!activeCanvasIds.has(id)&&entry.temporal?.mode!=='sequential')
      .sort((a,b)=>(a[1].lastUsedFrame??-1)-(b[1].lastUsedFrame??-1));
    for(const [id,entry] of evictable){
      if(liveCanvasCount<=4)break;
      try{entry.dispose();}catch{}
      rendersById.delete(id);
      gpuDevice.getCurrentCompositor()?.invalidateLeaf(id);
      liveCanvasCount--;
    }
  }
  return active;
}
let indexedImages=[];
function refreshIndexedImages(){
  indexedImages=[...document.querySelectorAll('img[src]:not([src=""]),img[data-hypit-artifact-src]')].map(element=>({
    element,
    spans:spans(element.closest('[data-hypit-element-id]')||element),
  }));
}
refreshIndexedImages();
function decodeImages(frame,signal){
  const pending=[];
  const seen=new Set();
  const enqueue=element=>{
    if(!element.hasAttribute('src')&&element.dataset.hypitArtifactSrc)element.src=element.dataset.hypitArtifactSrc;
    if(element.complete&&element.naturalWidth>0)return;
    pending.push(new Promise((resolve,reject)=>{
      const abort=()=>reject(signal.reason);
      if(signal.aborted){abort();return;}
      signal.addEventListener('abort',abort,{once:true});
      void element.decode().then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
    }));
  };
  for(const item of indexedImages){
    seen.add(item.element);
    if(inFrame(item.spans,frame))enqueue(item.element);
  }
  for(const element of document.images){
    if(seen.has(element))continue;
    if(!element.hasAttribute('src')&&!element.dataset.hypitArtifactSrc)continue;
    if(inFrame(spans(element.closest('[data-hypit-element-id]')||element),frame))enqueue(element);
  }
  return pending.length?Promise.all(pending):Promise.resolve();
}
function warmUpcomingImages(frame,horizon){
  const end=Math.min(state.frameCount,frame+horizon+1);
  for(const item of indexedImages){
    const element=item.element;
    if(element.hasAttribute('src')||!element.dataset.hypitArtifactSrc)continue;
    if(item.spans.some(span=>span.end>frame&&span.start<end)){
      element.src=element.dataset.hypitArtifactSrc;
      void element.decode().catch(()=>{});
    }
  }
}
function seekVideo(element,time,signal){
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>finish(new Error('Media seek timed out.')),1500);
    let target;
    let didSeek=false;
    const finish=error=>{
      clearTimeout(timer);
      element.removeEventListener('loadedmetadata',start);
      element.removeEventListener('loadeddata',onLoadedData);
      element.removeEventListener('seeked',onSeeked);
      element.removeEventListener('error',failed);
      signal.removeEventListener('abort',abort);
      if(error)reject(error); else resolve();
    };
    const abort=()=>finish(signal.reason);
    const failed=()=>finish(new Error('Cannot decode preview media.'));
    const onSeeked=()=>{
      if(didSeek&&!element.seeking&&element.readyState>=2)finish();
    };
    const onLoadedData=()=>{
      if(target!==undefined&&!element.seeking&&element.readyState>=2&&(!didSeek||Math.abs(element.currentTime-target)<=.05))finish();
    };
    const start=()=>{
      const dur=Number.isFinite(element.duration)&&element.duration>0?element.duration:Infinity;
      target=Math.max(0,Math.min(time,Number.isFinite(dur)?Math.max(0,dur-.001):time));
      if(!Number.isFinite(target)){failed();return;}
      if(!element.seeking&&element.readyState>=2&&Math.abs(element.currentTime-target)<=.008){
        finish();
        return;
      }
      try{
        didSeek=true;
        element.currentTime=target;
      }catch(error){finish(error);return;}
      if(!element.seeking&&element.readyState>=2)finish();
    };
    signal.addEventListener('abort',abort,{once:true});
    element.addEventListener('loadedmetadata',start);
    element.addEventListener('loadeddata',onLoadedData);
    element.addEventListener('seeked',onSeeked);
    element.addEventListener('error',failed);
    if(signal.aborted)abort();
    else if(element.error)failed();
    else if(element.readyState>=1)start();
  });
}
function renditionUrl(entry,options){
  return options?.sourceRenditions?.[entry.id]?.url ?? entry.element.dataset.hypitArtifactSrc;
}
function isNativeSource(entry,options){
  const rendition=options?.sourceRenditions?.[entry.id];
  if(rendition!==undefined)return rendition.native===true;
  return options.nativeSources.includes(entry.id);
}
function startDecoder(entry,options){
  const url=renditionUrl(entry,options);
  if(entry.element.hasAttribute('src')&&entry.activeSrc===url)return;
  entry.activeSrc=url;
  entry.nativeFailed=false;
  entry.liveFrame=undefined;
  entry.element.src=url;
}
const sourceFrameCache=new Map();
let sourceFrameCacheBytes=0;
const maxSourceFrameCacheBytes=48*1024*1024;
const maxSourceFrameCacheCount=24;
function getCachedSourceFrame(url){
  const cached=sourceFrameCache.get(url);
  if(!cached)return null;
  sourceFrameCache.delete(url);
  sourceFrameCache.set(url,cached);
  return cached.bitmap;
}
function putCachedSourceFrame(url,bitmap){
  const existing=sourceFrameCache.get(url);
  if(existing){
    if(existing.bitmap!==bitmap)existing.bitmap.close();
    sourceFrameCacheBytes-=existing.bytes;
    sourceFrameCache.delete(url);
  }
  const bytes=Math.max(1,bitmap.width*bitmap.height*4);
  sourceFrameCache.set(url,{bitmap,bytes});
  sourceFrameCacheBytes+=bytes;
  while((sourceFrameCacheBytes>maxSourceFrameCacheBytes||sourceFrameCache.size>maxSourceFrameCacheCount)&&sourceFrameCache.size>1){
    const [oldKey,oldEntry]=sourceFrameCache.entries().next().value;
    sourceFrameCache.delete(oldKey);
    sourceFrameCacheBytes-=oldEntry.bytes;
    oldEntry.bitmap.close();
  }
}
async function prepareSeekSource(entry,frame,options,signal){
  const sample=entry.frames[frame];
  if(sample===null)return;
  const url=renditionUrl(entry,options);
  if(entry.activeSrc!==undefined&&entry.activeSrc!==url){
    entry.nativeFailed=false;
    entry.liveFrame=undefined;
  }
  if(videoPool.supported&&url){
    const acquired=await videoPool.decodeAtTime(url,seconds(sample.position),sample.side,entry.reconstruction??'sided',signal,entry.id,'scrub');
    if(acquired!==null){
      return {entry,video:false,source:acquired.frame,release:acquired.release};
    }
  }
  if(isNativeSource(entry,options)&&sample.side==='after'&&!entry.nativeFailed){
    startDecoder(entry,options);
    try{
      await seekVideo(entry.element,seconds(sample.position),signal);
      entry.nativeFailures=0;
      return {entry,video:false,source:entry.element};
    }catch(error){
      signal.throwIfAborted();
      entry.nativeFailures=(entry.nativeFailures??0)+1;
      if(entry.element.error||entry.nativeFailures>=2){
        entry.nativeFailed=true;
        releaseDecoder(entry);
      }
    }
  }
  if(!options.frameBase)return {entry,video:false,source:null};
  const frameUrl=options.frameBase+'/'+encodeURIComponent(entry.id)+'/'+frame+'.png';
  const cached=getCachedSourceFrame(frameUrl);
  if(cached)return {entry,video:false,source:cached};
  const response=await fetch(frameUrl,{signal});
  if(!response.ok)throw new Error('Cannot read preview source '+entry.id+' at frame '+frame+'.');
  const source=await createImageBitmap(await response.blob());
  putCachedSourceFrame(frameUrl,source);
  return {entry,video:false,source};
}
// Keep a few previously visible decoders warm for repeated seeks across cuts.
const idleDecoders=new Set();
const idleDecoderLimit=4;
function releaseDecoder(entry){
  idleDecoders.delete(entry);
  entry.warming?.controller.abort();
  entry.warming=undefined;
  entry.activeSrc=undefined;
  if(!entry.element.hasAttribute('src'))return;
  entry.element.removeAttribute('src');
  entry.element.load();
}
function warmDecoder(frame,options){
  const horizon=Math.max(options.lookAhead||0,60);
  warmUpcomingImages(frame,Math.max(horizon,90));
  const limit=frame+horizon+1;
  const upcoming=[];
  for(const entry of videos){
    if(entry.frames[frame]!==null)continue;
    for(let future=frame+1;future<Math.min(limit,entry.frames.length);future++){
      if(entry.frames[future]==null)continue;
      upcoming.push({entry,nextFrame:future});
      break;
    }
  }
  upcoming.sort((a,b)=>a.nextFrame-b.nextFrame);
  for(const item of upcoming.slice(0,3)){
    const url=renditionUrl(item.entry,options);
    if(videoPool.supported&&url)videoPool.prefetch(url);
  }
  for(const entry of videos){
    if(entry.frames[frame]!==null){
      idleDecoders.delete(entry);
      continue;
    }
    if(!entry.element.paused)pauseVideo(entry);
    if(entry.element.hasAttribute('src')){
      entry.warming?.controller.abort();
      entry.warming=undefined;
      idleDecoders.add(entry);
    }
  }
  while(idleDecoders.size>idleDecoderLimit)releaseDecoder(idleDecoders.values().next().value);
}
function pauseVideo(entry){
  entry.element.pause();
  entry.liveFrame=undefined;
  entry.playStarting=0;
}
async function preparePlayingSource(entry,frame,options,signal){
  const sample=entry.frames[frame];
  const url=renditionUrl(entry,options);
  if(entry.activeSrc!==undefined&&entry.activeSrc!==url){
    entry.nativeFailed=false;
    entry.nativeFailures=0;
    entry.liveFrame=undefined;
    entry.playStarting=0;
    entry.warming?.controller.abort();
    entry.warming=undefined;
  }
  // Primary unified path: exact hardware WebCodecs VideoDecoder (zero HTML <video> playbackRate drift).
  if(videoPool.supported&&url){
    const acquired=await videoPool.decodeAtTime(url,seconds(sample.position),sample.side,entry.reconstruction??'sided',signal,entry.id,'sequential');
    if(acquired!==null){
      return {entry,video:false,source:acquired.frame,release:acquired.release};
    }
  }
  const next=entry.frames[frame+1];
  const rate=sample?.side==='after'&&next?.side==='after'
    ? (seconds(next.position)-seconds(sample.position))*(state.frameRate.numerator/state.frameRate.denominator) : 0;
  const native=isNativeSource(entry,options)&&!entry.nativeFailed;
  if(rate>=.25&&rate<=4&&native){
    const element=entry.element;
    startDecoder(entry,options);
    const time=seconds(sample.position);
    try{
      if(element.seeking||element.readyState<2||Math.abs(element.currentTime-time)>.15){
        await seekVideo(element,time,signal);
      }
      signal.throwIfAborted();
      entry.nativeFailures=0;
      return {entry,video:true,rate,frame};
    }catch{
      signal.throwIfAborted();
      if(element.readyState>=2)return {entry,video:true,rate,frame};
      return {entry,video:false,source:null};
    }
  }
  if(native&&entry.element.readyState>=2)return {entry,video:false,source:entry.element};
  return {entry,video:false,source:null};
}
function showPlayingSource(value){
  if(!value.video){
    if(value.source!==null)value.entry.currentFrameSource=value.source;
    return;
  }
  const {entry,frame,rate}=value;
  const element=entry.element;
  entry.currentFrameSource=element;
  if(Math.abs(element.playbackRate-rate)>.0001)element.playbackRate=rate;
  entry.liveFrame=frame;
  if(element.paused){
    const now=performance.now();
    if(!(entry.playStarting>0&&(now-entry.playStarting)<450)){
      entry.playStarting=now;
      void element.play().then(()=>{entry.playStarting=0;}).catch(()=>{
        entry.playStarting=0;
        if(entry.liveFrame!==undefined)entry.nativeFailed=true;
      });
    }
  }else{
    entry.playStarting=0;
  }
}
function disposeCanvasLeaves(){
  for(const [id,entry] of [...rendersById]){
    if(entry?.kind==='canvas'){
      try{entry.dispose();}catch{}
      rendersById.delete(id);
    }
  }
}
let videoPool;
const gpuDevice=(${createDisplaySurface.toString()})({
  getCanvasSize:()=>state.canvas,
  createCompositor:(canvas,epoch)=>createPictureCompositor(canvas,epoch),
  createContextLostError:(stage)=>createContextLostError(stage),
  onInvalidate:()=>{
    disposeCanvasLeaves();
    try{videoPool?.clear();}catch{}
  },
});
const getCompositor=()=>gpuDevice.ensureCompositor();
videoPool=(${createWebCodecsVideoPool.toString()})({
  waitForFrame,
  presentExternalFrame:(source,density)=>gpuDevice.presentExternalFrame(source,density),
});

async function presentFrame(frame,options,signal,playing){
  assertFrame(frame);
  const density=gpuDevice.getEffectiveDensity(options?.density??1);
  const comp=getCompositor();
  try{
    const prepared=[];
    try{
      const results=await Promise.allSettled([
        decodeImages(frame,signal),
        ...videos.map(async entry=>{
          if(entry.frames[frame]===null){entry.currentFrameSource=null;return;}
          const value=await (playing ? preparePlayingSource(entry,frame,options,signal) : prepareSeekSource(entry,frame,options,signal));
          if(value)prepared.push(value);
        })
      ]);
      signal.throwIfAborted();
      const failed=results.find(result=>result.status==='rejected');
      if(failed)throw failed.reason;
      showFrame(frame);
      for(const value of prepared)showPlayingSource(value);
      const activeEntries=activeRenders(frame);
      if(!playing){
        const pendingCanvas=activeEntries.filter(entry=>entry.kind==='canvas'&&!entry.ready);
        if(pendingCanvas.length>0)await waitForFrame(Promise.all(pendingCanvas.map(entry=>entry.readyPromise)),signal);
        signal.throwIfAborted();
      }
      for(const entry of activeEntries)renderEntry(entry,frame);
      warmDecoder(frame,options);
      await waitForFrame(Promise.all(frameEvents(frame,signal)),signal);
      await Promise.all([decodeImages(frame,signal),document.fonts.ready]);
      signal.throwIfAborted();
      checkVisual();
      const rendered=await comp.renderFrame(frame,signal,density,null,true);
      gpuDevice.hideFallback2d();
      return rendered;
    }finally{
      for(const value of prepared){
        if(value.release){
          if(value.entry.currentFrameSource===value.source)value.entry.currentFrameSource=null;
          value.release();
        }
      }
    }
  }catch(error){
    if(error?.code==='WEBGL_CONTEXT_LOST')gpuDevice.markLost(error.message||'present');
    throw error;
  }
}
let installedRevision=0;
function installTransforms(previous={}){
  for(const id of Object.keys(previous))if(state.document.transforms[id]===undefined)document.getElementById(id)?.style.removeProperty('transform');
  for(const [id,value] of Object.entries(state.document.transforms)){
    const element=document.getElementById(id);
    if(!element)throw new Error('Missing transform node '+id);
    element.style.transform=value;
  }
}
function installStyles(){
  const {width,height}=state.canvas;
  document.getElementById('hypit-program-style').textContent=
    'html,body{margin:0;width:'+width+'px;height:'+height+'px;overflow:hidden;background:transparent}*{box-sizing:border-box}#hypit-program{position:relative;width:100%;height:100%;overflow:hidden}#hypit-presentation{display:block;width:100%;height:100%}#hypit-scene{position:fixed;left:-99999px;top:0;width:'+width+'px;height:'+height+'px;overflow:hidden;pointer-events:none}';
  const styles=document.head.querySelectorAll('style[data-hypit-style]');
  for(const element of styles)if(state.document.styles[element.dataset.hypitStyle]===undefined)element.remove();
  for(const [id,css] of Object.entries(state.document.styles)){
    let element=document.getElementById('style-'+id);
    if(!element){element=document.createElement('style');element.id='style-'+id;element.dataset.hypitStyle=id;document.head.append(element);}
    if(element.textContent!==css)element.textContent=css;
  }
}
installStyles();
installTransforms();
function applyProgramUpdate(update){
  if(update.baseRevision!==installedRevision||!Number.isSafeInteger(update.revision)||update.revision<=installedRevision)
    throw new Error('HTML Program update base does not match installed revision '+installedRevision+'.');
  if(captureController)throw new Error('Cannot update an executing HTML frame.');
  const previousTransforms=state.document.transforms;
  const transforms={...previousTransforms,...update.transforms.upsert};
  for(const id of update.transforms.remove)delete transforms[id];
  const nodeSpans={...state.document.spans,...update.spans.upsert};
  for(const id of update.spans.remove)delete nodeSpans[id];
  const transfers=state.document.transfers.slice(0,update.transfers.length);
  for(const change of update.transfers.changes){
    if(!Number.isSafeInteger(change.index)||change.index<0||change.index>=update.transfers.length)throw new Error('Invalid RGB transfer index.');
    const value={...transfers[change.index],...change.set};for(const key of change.remove)delete value[key];transfers[change.index]=value;
  }
  if(transfers.length!==update.transfers.length||Array.from(transfers).some(value=>!value))throw new Error('Missing RGB transfer.');
  const changedStyles=new Set([...Object.keys(update.styles.upsert),...update.styles.remove]);
  const sharedStyleChanged=[...changedStyles].some(id=>!state.document.nodes[id]);
  const styleRoots=[...changedStyles].map(id=>document.getElementById(id)).filter(Boolean);
  const changedSetupStyle=entry=>rendersById.has(entry.id)
    &&(sharedStyleChanged||styleRoots.some(root=>root.contains(document.getElementById(entry.id))));
  if(Object.keys(update.state).length===0&&Object.keys(update.nodes.upsert).length===0&&update.nodes.remove.length===0
    &&Object.keys(update.spans.upsert).length===0&&update.spans.remove.length===0
    &&Object.keys(update.document).every(key=>key==='lutTables'||key==='compositor'||key==='segments')&&!entries.some(changedSetupStyle)){
    const styles={...state.document.styles,...update.styles.upsert};
    for(const id of update.styles.remove)delete styles[id];
    state={...state,document:{...state.document,...update.document,spans:nodeSpans,styles,transfers,transforms}};
    rgbTransfers=state.document.transfers;
    if(update.document.lutTables!==undefined){gpuDevice.getCurrentCompositor()?.clearTables();lutTables=structuredClone(state.document.lutTables);}
    if(Object.keys(update.styles.upsert).length||update.styles.remove.length){
      installStyles();
      if(sharedStyleChanged)gpuDevice.getCurrentCompositor()?.invalidateAllLeaves();
      else for(const id of changedStyles)gpuDevice.getCurrentCompositor()?.invalidateLeaf(id);
    }
    installTransforms(previousTransforms);
    installedRevision=update.revision;
    return {revision:installedRevision};
  }
  const nodes={...state.document.nodes,...update.nodes.upsert};
  for(const id of update.nodes.remove)delete nodes[id];
  const styles={...state.document.styles,...update.styles.upsert};
  for(const id of update.styles.remove)delete styles[id];
  const next={...state,...update.state,document:{...state.document,...update.document,nodes,spans:nodeSpans,styles,transfers,transforms}};
  const seen=new Set();
  const validate=id=>{if(seen.has(id)||!nodes[id])throw new Error('Invalid HTML node reference '+id);seen.add(id);for(const child of nodes[id].children)validate(child);};
  validate(next.document.root);
  if(seen.size!==Object.keys(nodes).length)throw new Error('Unreachable HTML nodes.');
  const oldEntries=new Map(entries.map(entry=>[entry.id,entry]));
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const replace=new Set(Object.keys(update.nodes.upsert));
  for(const entry of next.document.entries){
    const old=oldEntries.get(entry.id);
    if(changedSetupStyle(entry)||!old||old.kind!==entry.kind||!same(old.data,entry.data)||!same(old.resources,entry.resources)
      ||!same(old.reference,entry.reference)||setups[old?.setup]!==next.document.setups[entry.setup]
      ||(old?.prepare===undefined?undefined:setups[old.prepare])!==(entry.prepare===undefined?undefined:next.document.setups[entry.prepare])
      ||!same(old.temporal,entry.temporal)
      ||(old?.sourceTimes===undefined)!==(entry.sourceTimes===undefined)
      ||entry.sourceTimes===undefined&&!same(state.frameRate,next.frameRate))replace.add(entry.id);
  }
  const elements=new Map(Object.keys(state.document.nodes).map(id=>[id,document.getElementById(id)]));
  // Prepare changed shells before changing any live nodes.
  const shells=new Map();
  for(const id of seen)if(replace.has(id)||!elements.get(id)){
    const template=document.createElement('template');template.innerHTML=nodes[id].html;
    const root=template.content.firstElementChild;
    if(!root||root.id!==id||template.content.childElementCount!==1)throw new Error('Invalid HTML node shell '+id);
    const slots=[...root.querySelectorAll('template[data-hypit-child]')];
    if(!same(slots.map(slot=>slot.dataset.hypitChild),nodes[id].children))throw new Error('Invalid HTML node children '+id);
    shells.set(id,root);
  }
  failures.length=0;
  for(const [id,entry] of rendersById)if(!seen.has(id)||shells.has(id)){entry?.dispose();rendersById.delete(id);}
  const mount=id=>{
    const root=shells.get(id)??elements.get(id);
    if(shells.has(id))for(const slot of [...root.querySelectorAll('template[data-hypit-child]')])slot.replaceWith(mount(slot.dataset.hypitChild));
    else for(const child of nodes[id].children){const current=elements.get(child);const desired=mount(child);if(current!==desired)current.replaceWith(desired);}
    return root;
  };
  const root=mount(next.document.root);
  const container=document.getElementById('hypit-scene');
  if(container.firstElementChild!==root)container.replaceChildren(root);
  const oldVideos=new Map(videos.map(entry=>[entry.id,entry]));
  state=next;
  entries=state.document.entries;setups=state.document.setups;controlPlans=state.document.controlPlans;
  for(const entry of entries){const runtime=rendersById.get(entry.id);if(runtime){
    for(const key of ['sourceTimes','controls'])if(entry[key]===undefined)delete runtime[key];
    Object.assign(runtime,entry);
  }}
  const liveSetups=new Set(setups);
  for(const script of setupFactories.keys())if(!liveSetups.has(script))setupFactories.delete(script);
  for(const script of prepareFactories.keys())if(!liveSetups.has(script))prepareFactories.delete(script);
  outputFrames=state.document.outputFrames;sampleIndices=outputFrames===null?null:new Map(outputFrames.map((frame,index)=>[frame,index]));
  sourcePlans=state.sources;
  rgbTransfers=state.document.transfers;
  if(update.document.lutTables!==undefined){gpuDevice.getCurrentCompositor()?.clearTables();lutTables=structuredClone(state.document.lutTables);}
  videos=sourcePlans.map(plan=>{
    const old=oldVideos.get(plan.id);
    if(old&&old.element===document.querySelector('[data-hypit-video-source="'+plan.id+'"]')){oldVideos.delete(plan.id);if(!same(old.frames,plan.frames))old.preparedUrl=undefined;return Object.assign(old,plan);}
    return createVideo(plan);
  });
  videosById=new Map(videos.map(entry=>[entry.id,entry]));
  const liveVideoUrls=new Set(videos.map(entry=>entry.element?.dataset?.hypitArtifactSrc||entry.element?.getAttribute?.('src')).filter(Boolean));
  for(const entry of oldVideos.values()){
    pauseVideo(entry);
    releaseDecoder(entry);
    const oldUrl=entry.element?.dataset?.hypitArtifactSrc||entry.element?.getAttribute?.('src');
    if(oldUrl&&!liveVideoUrls.has(oldUrl))videoPool.releaseUrl(oldUrl);
    if(entry.preparedObjectUrl)URL.revokeObjectURL(entry.preparedObjectUrl);
  }
  if(liveVideoUrls.size===0)videoPool.clear();
  installStyles();
  installTransforms(previousTransforms);
  contributions=[...document.querySelectorAll('[data-hypit-element-id]')].map(element=>({element,spans:spans(element)}));
  contributionAt=indexFrameWork(contributions);visibleContributions=new Set();
  for(const {element} of contributions)element.style.display='none';
  refreshPictureGeometry();
  refreshIndexedImages();
  renderEntries=entries.map(entry=>({entry,spans:spans(document.getElementById(entry.id))}));
  renderAt=indexFrameWork(renderEntries);
  for(const id of shells.keys())gpuDevice.getCurrentCompositor()?.invalidateLeaf(id);
  for(const id of changedStyles)gpuDevice.getCurrentCompositor()?.invalidateLeaf(id);
  gpuDevice.getCurrentCompositor()?.pruneLive(seen,new Set(videos.map(entry=>entry.id)));
  gpuDevice.getCurrentCompositor()?.precompileShaders?.();
  installedRevision=update.revision;
  return {revision:installedRevision};
}
let captureController;
async function prepareFrameForCapture(frame,signal){
  showFrame(frame);
  signal.throwIfAborted();
  await waitForFrame(Promise.all([decodeImages(frame,signal),document.fonts.ready]),signal);
  signal.throwIfAborted();
  const activeEntries=activeRenders(frame);
  const pendingCanvas=activeEntries.filter(entry=>entry.kind==='canvas'&&!entry.ready);
  if(pendingCanvas.length>0)await waitForFrame(Promise.all(pendingCanvas.map(entry=>entry.readyPromise)),signal);
  signal.throwIfAborted();
  for(const entry of activeEntries)renderEntry(entry,frame);
  const releases=[];
  const results=await Promise.allSettled([
    ...frameEvents(frame,signal).map(value=>waitForFrame(value,signal)),
    ...videos.map(async entry=>{
      const release=await drawSourceFrame(entry,frame,signal);
      if(release)releases.push(release);
    })
  ]);
  const releaseAll=()=>{for(const fn of releases.splice(0)){try{fn();}catch{}}};
  try{
    signal.throwIfAborted();
    const failed=results.find(result=>result.status==='rejected');
    if(failed)throw failed.reason;
    await waitForFrame(Promise.all([decodeImages(frame,signal),document.fonts.ready]),signal);
    signal.throwIfAborted();
    checkVisual();
    return releaseAll;
  }catch(error){
    releaseAll();
    throw error;
  }
}
async function renderCompositorFrameForCapture(frame,signal,density,presentToScreen){
  gpuDevice.setMode('headless');
  for(let attempt=0;attempt<2;attempt+=1){
    const comp=await gpuDevice.ensureReady(signal);
    try{
      await comp.renderFrame(frame,signal,density,null,presentToScreen);
      return;
    }catch(error){
      if(error?.code==='WEBGL_CONTEXT_LOST'&&attempt===0){
        gpuDevice.markLost(error.message||'capture-render');
        continue;
      }
      throw error;
    }
  }
}
const webcodecsExporter=(${createWebCodecsExporter.toString()})({
  async renderFrameToCanvas(frame,signal){
    lastCaptureTierCUsed=false;
    const decodeStart=performance.now();
    const release=await prepareFrameForCapture(frame,signal);
    const decodeMs=performance.now()-decodeStart;
    const tierCUsed=lastCaptureTierCUsed;
    try{
      const renderStart=performance.now();
      await renderCompositorFrameForCapture(frame,signal,1,true);
      const renderMs=performance.now()-renderStart;
      return {canvas:document.getElementById('hypit-presentation'),decodeMs,renderMs,tierCUsed};
    }finally{
      release();
    }
  },
  getStaticSignature(frame){
    try{return getCompositor().staticSignatureAt(frame);}catch{return null;}
  },
  hasDynamicVisualAt(frame){
    return activeRenders(frame).length>0||videos.some(entry=>entry.frames[frame]!=null);
  },
  resetDecodeStats(){videoPool.resetStats();},
  getDecodeStats(){return videoPool.getStats();},
  resetRenderStats(){try{gpuDevice.getCurrentCompositor()?.resetRenderStats?.();}catch{}},
  getRenderStats(){try{return gpuDevice.getCurrentCompositor()?.getRenderStats?.()??{htmlLeafRasterizations:0};}catch{return {htmlLeafRasterizations:0};}},
});
window.__hypitFrameProgram={
  get frameCount(){return state.frameCount},prepare,
  get revision(){return installedRevision},update:applyProgramUpdate,
  getGpuInfo(){return getCompositor().getGpuInfo();},
  async ensureGpuReady(){
    gpuDevice.setMode('headless');
    const comp=await gpuDevice.ensureReady();
    return comp.getGpuInfo();
  },
  getDeviceState(){return gpuDevice.getState();},
  getDeviceError(){return gpuDevice.getError();},
  onDeviceState(listener){return gpuDevice.subscribe(listener);},
  recoverDevice(){return gpuDevice.recover();},
  pausePlayback(){for(const entry of videos)pauseVideo(entry);},
  warmFrame(frame,options){
    if(!Number.isSafeInteger(frame)||frame<0||frame>=state.frameCount)return;
    warmDecoder(Math.max(0,frame-1),options);
  },
  seekFrame(frame,options,signal){return presentFrame(frame,options,signal,false);},
  playFrame(frame,options,signal){return presentFrame(frame,options,signal,true);},
  get supportsSegmentDecode(){return videoPool.supported;},
  prefetchSegment(_signature,url){videoPool.prefetch(url);},
  presentSegmentFrame(_signature,url,localFrame,density,signal){return videoPool.presentAtIndex(url,localFrame,density,signal);},
  clearSegmentDecoders(){videoPool.clear();},
  cancelFrame(){captureController?.abort(new DOMException('HTML frame demand cancelled.','AbortError'));},
  async applyFrame(frame,options){
    assertFrame(frame);
    const controller=new AbortController();
    captureController=controller;
    const signal=controller.signal;
    let release;
    try{
      release=await prepareFrameForCapture(frame,signal);
      await renderCompositorFrameForCapture(frame,signal,options?.density??1,undefined);
    }catch(error){
      if(error?.code==='WEBGL_CONTEXT_LOST')gpuDevice.markLost(error.message||'applyFrame');
      throw error;
    }finally{
      release?.();
      if(captureController===controller)captureController=undefined;
    }
  },
  async exportWebCodecs(request){
    const controller=new AbortController();
    captureController=controller;
    const signal=controller.signal;
    captureSequentialMode=true;
    try{
      return await webcodecsExporter.exportRange(request,signal);
    }catch(error){
      if(error?.code==='WEBGL_CONTEXT_LOST')gpuDevice.markLost(error.message||'exportWebCodecs');
      throw error;
    }finally{
      captureSequentialMode=false;
      if(captureController===controller)captureController=undefined;
    }
  }
};`;
