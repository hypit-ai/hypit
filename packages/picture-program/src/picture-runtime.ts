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
      const canvasBaseContext={
        ...context,
        reference:entry.reference===undefined?undefined:Object.freeze({...entry.reference}),
        frameRate:state.frameRate.numerator/state.frameRate.denominator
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
    if(entry.sourceTimes===undefined)Object.defineProperties(context,{
      reference:{value:entry.reference===undefined?undefined:Object.freeze({...entry.reference})},
      frameRate:{value:state.frameRate.numerator/state.frameRate.denominator},
      controlPosition:{value:(name,frame)=>{
        const indexInPlans=runtime.controls?.[name];
        const values=indexInPlans===undefined?undefined:controlPlans[indexInPlans];
        if(values===undefined)throw new Error('Undeclared Control '+name);
        const index=sampleIndices===null?Math.max(0,Math.min(values.length-1,Math.floor(frame))):sampleIndices.get(Math.floor(frame));
        return index===undefined?undefined:values[index]??undefined;
      }}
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
async function drawSourceFrame(entry,frame,signal){
  signal.throwIfAborted();
  const sample=entry.frames[frame];
  if(sample==null){
    entry.currentFrameSource=null;
    if(entry.preparedObjectUrl){entry.image.removeAttribute('src');URL.revokeObjectURL(entry.preparedObjectUrl);entry.preparedObjectUrl=undefined;entry.preparedUrl=undefined;}
    return;
  }
  if(preparedSourceFrameBase===undefined){
    if(entry.element.hasAttribute('src'))await seekVideo(entry.element,seconds(sample.position),signal);
    entry.currentFrameSource=entry.element;
    return;
  }
  if(preparedSourceFrameFormat==='rgba'){
    const url=preparedSourceFrameBase+'/'+encodeURIComponent(entry.id)+'/'+frame+'.rgba';
    if(entry.preparedUrl===url&&entry.currentFrameSource&&entry.currentFrameSource.kind==='rgba'){
      return;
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
    return;
  }
  const url=preparedSourceFrameBase+'/'+encodeURIComponent(entry.id)+'/'+frame+'.png';
  if(entry.preparedUrl===url&&entry.image.complete&&entry.image.naturalWidth>0){
    entry.currentFrameSource=entry.image;
    return;
  }
  const response=await fetch(url,{signal});
  if(!response.ok)throw new Error('Cannot prepare source frame '+entry.id+' at '+frame+'.');
  const blob=await response.blob();
  signal.throwIfAborted();
  const objectUrl=URL.createObjectURL(blob),previous=entry.preparedObjectUrl;
  try{
    entry.image.src=objectUrl;
    await waitForFrame(entry.image.decode(),signal);
    signal.throwIfAborted();
    entry.preparedUrl=url;entry.preparedObjectUrl=objectUrl;
    entry.currentFrameSource=entry.image;
    if(previous)URL.revokeObjectURL(previous);
  }catch(error){
    if(previous)entry.image.src=previous;else entry.image.removeAttribute('src');
    URL.revokeObjectURL(objectUrl);
    throw error;
  }
}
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
  for(const {entry} of renderAt(frame)){
    if(!rendersById.has(entry.id))rendersById.set(entry.id,prepareRender(entry));
    const render=rendersById.get(entry.id);
    if(render)active.push(render);
  }
  return active;
}
function decodeImages(frame,signal){
  const images=[...document.querySelectorAll('img[src]:not([src=""]),img[data-hypit-artifact-src]')];
  return Promise.all(images.filter(element=>inFrame(spans(element.closest('[data-hypit-element-id]')||element),frame))
    .map(element=>{
      if(!element.hasAttribute('src'))element.src=element.dataset.hypitArtifactSrc;
      if(element.complete&&element.naturalWidth>0)return;
      return new Promise((resolve,reject)=>{
        const abort=()=>reject(signal.reason);
        if(signal.aborted){abort();return;}
        signal.addEventListener('abort',abort,{once:true});
        void element.decode().then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
      });
    }));
}
function seekVideo(element,time,signal){
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>finish(new Error('Media seek timed out.')),3500);
    let target;
    const finish=error=>{
      clearTimeout(timer);
      element.removeEventListener('loadedmetadata',start);
      element.removeEventListener('loadeddata',decoded);
      element.removeEventListener('seeked',decoded);
      element.removeEventListener('error',failed);
      signal.removeEventListener('abort',abort);
      if(error)reject(error); else resolve();
    };
    const abort=()=>finish(signal.reason);
    const failed=()=>finish(new Error('Cannot decode preview media.'));
    const decoded=()=>{
      if(target!==undefined&&!element.seeking&&element.readyState>=2&&Math.abs(element.currentTime-target)<.002)finish();
    };
    const start=()=>{
      target=Math.max(0,Math.min(time,Math.max(0,element.duration-.000001)));
      if(!Number.isFinite(target)){failed();return;}
      try{
        if(Math.abs(element.currentTime-target)>.000001)element.currentTime=target;
      }catch(error){finish(error);return;}
      decoded();
    };
    signal.addEventListener('abort',abort,{once:true});
    element.addEventListener('loadedmetadata',start);
    element.addEventListener('loadeddata',decoded);
    element.addEventListener('seeked',decoded);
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
const maxSourceFrameCacheBytes=96*1024*1024;
const maxSourceFrameCacheCount=48;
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
  if(isNativeSource(entry,options)&&sample.side==='after'&&!entry.nativeFailed){
    startDecoder(entry,options);
    try{
      await seekVideo(entry.element,seconds(sample.position),signal);
      return {entry,source:entry.element};
    }catch(error){
      signal.throwIfAborted();
      entry.nativeFailed=true;
      releaseDecoder(entry);
    }
  }
  const frameUrl=options.frameBase+'/'+encodeURIComponent(entry.id)+'/'+frame+'.png';
  const cached=getCachedSourceFrame(frameUrl);
  if(cached)return {entry,source:cached};
  const response=await fetch(frameUrl,{signal});
  if(!response.ok)throw new Error('Cannot read preview source '+entry.id+' at frame '+frame+'.');
  const source=await createImageBitmap(await response.blob());
  putCachedSourceFrame(frameUrl,source);
  return {entry,source};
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
  let warm;
  let nextFrame=frame+options.lookAhead+1;
  for(const entry of videos){
    if(entry.frames[frame]!==null||entry.nativeFailed||!isNativeSource(entry,options))continue;
    for(let future=frame+1;future<Math.min(nextFrame,entry.frames.length);future++){
      if(entry.frames[future]?.side!=='after')continue;
      warm=entry;
      nextFrame=future;
      break;
    }
  }
  for(const entry of videos){
    if(entry.frames[frame]!==null){
      idleDecoders.delete(entry);
      continue;
    }
    if(!entry.element.paused)pauseVideo(entry);
    if(entry===warm){
      idleDecoders.delete(entry);
      if(entry.warming?.frame!==nextFrame){
        entry.warming?.controller.abort();
        startDecoder(entry,options);
        const controller=new AbortController();
        entry.warming={frame:nextFrame,controller};
        void seekVideo(entry.element,seconds(entry.frames[nextFrame].position),controller.signal).catch(()=>{});
      }
    }else if(entry.element.hasAttribute('src')){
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
}
async function preparePlayingSource(entry,frame,options,signal){
  const sample=entry.frames[frame];
  const next=entry.frames[frame+1];
  const rate=sample?.side==='after'&&next?.side==='after'
    ? (seconds(next.position)-seconds(sample.position))*(state.frameRate.numerator/state.frameRate.denominator) : 0;
  const url=renditionUrl(entry,options);
  if(entry.activeSrc!==undefined&&entry.activeSrc!==url){
    entry.nativeFailed=false;
    entry.liveFrame=undefined;
  }
  if(rate>=.25&&rate<=4&&isNativeSource(entry,options)&&!entry.nativeFailed){
    const element=entry.element;
    entry.warming?.controller.abort();
    entry.warming=undefined;
    startDecoder(entry,options);
    const time=seconds(sample.position);
    try{
      if(entry.liveFrame===undefined||element.seeking||Math.abs(element.currentTime-time)>.08){
        await seekVideo(element,time,signal);
      }
      signal.throwIfAborted();
      return {entry,video:true,rate,frame};
    }catch(error){
      signal.throwIfAborted();
      entry.nativeFailed=true;
      releaseDecoder(entry);
    }
  }
  pauseVideo(entry);
  return prepareSeekSource(entry,frame,options,signal);
}
function showPlayingSource(value){
  if(!value.video){
    value.entry.currentFrameSource=value.source;
    return;
  }
  const {entry,frame,rate}=value;
  const element=entry.element;
  entry.currentFrameSource=element;
  if(Math.abs(element.playbackRate-rate)>.0001)element.playbackRate=rate;
  entry.liveFrame=frame;
  if(element.paused)void element.play().catch(()=>{
    if(entry.liveFrame!==undefined)entry.nativeFailed=true;
  });
}
const presentation=document.getElementById('hypit-presentation');
let compositor;
const getCompositor=()=>compositor??(compositor=createPictureCompositor(presentation));
function computeRenditionKey(options){
  const renditions=options?.sourceRenditions;
  if(!renditions||typeof renditions!=='object')return '';
  const keys=Object.keys(renditions).sort();
  let out='';
  for(const k of keys){
    const r=renditions[k];
    if(r?.url)out+=k+'='+r.url+';';
  }
  return out;
}
function samplingPolicyFor(options,playing){
  const dt=state.frameRate.denominator/state.frameRate.numerator;
  const mode=options?.draft===true?'draft':(options?.policyMode??(playing?'realtime':'paused'));
  const renditionKey=computeRenditionKey(options);
  const canL2=Boolean(options?.l2CacheBase);
  if(mode==='draft')return {mode:'draft',renditionKey,temporalToleranceSec:0,allowLowerDensityFallback:false,writeBackL1:false,writeBackL2:false};
  if(mode==='delivery')return {mode:'delivery',renditionKey,temporalToleranceSec:0,allowLowerDensityFallback:false,writeBackL1:false,writeBackL2:false};
  if(mode==='render-locked')return {mode:'render-locked',renditionKey,temporalToleranceSec:0,allowLowerDensityFallback:false,writeBackL1:true,writeBackL2:canL2};
  if(mode==='scrub')return {mode:'scrub',renditionKey,temporalToleranceSec:Math.min(0.5*dt,0.020),allowLowerDensityFallback:true,writeBackL1:false,writeBackL2:false};
  if(mode==='realtime')return {mode:'realtime',renditionKey,temporalToleranceSec:Math.min(0.25*dt,0.010),allowLowerDensityFallback:true,writeBackL1:true,writeBackL2:canL2};
  return {mode:'paused',renditionKey,temporalToleranceSec:Math.min(0.5*dt,0.020),allowLowerDensityFallback:true,writeBackL1:true,writeBackL2:canL2};
}
const l2WriteQueue=[];
let l2Writing=false;
function drainL2Writes(){
  if(l2Writing||l2WriteQueue.length===0)return;
  l2Writing=true;
  const item=l2WriteQueue.shift();
  void Promise.resolve(item.blobPromise).then(async blob=>{
    if(!blob||blob.size===0)return;
    const params=new URLSearchParams({
      bucket:item.meta.bucketKey,
      static:item.meta.isStatic?'1':'0',
      num:item.meta.timeNum,
      den:item.meta.timeDen,
      sec:String(item.meta.timeSec),
      density:String(item.meta.density),
      width:String(item.meta.width),
      height:String(item.meta.height),
    });
    await fetch(item.base+'/frame?'+params,{
      method:'PUT',
      headers:{'content-type':blob.type||'image/webp'},
      body:blob,
    }).catch(()=>{});
  }).catch(()=>{}).finally(()=>{l2Writing=false;drainL2Writes();});
}
function enqueueL2Write(base,meta,blobPromise){
  if(!base||!meta||!blobPromise)return;
  if(l2WriteQueue.length>=6)l2WriteQueue.shift();
  l2WriteQueue.push({base,meta,blobPromise});
  drainL2Writes();
}
async function tryFetchL2Cached(frame,density,policy,options,signal,presentToScreen){
  const base=options?.l2CacheBase;
  if(!base||policy.mode==='draft'||policy.mode==='delivery')return null;
  const comp=getCompositor();
  const meta=comp.getCacheKeyMeta(frame,density,policy);
  if(!meta)return null;
  const params=new URLSearchParams({
    bucket:meta.bucketKey,
    static:meta.isStatic?'1':'0',
    num:meta.timeNum,
    den:meta.timeDen,
    sec:String(meta.timeSec),
    density:String(density),
    tol:String(policy.temporalToleranceSec??0),
    lower:policy.allowLowerDensityFallback?'1':'0',
  });
  let response;
  try{response=await fetch(base+'/frame?'+params,{signal});}
  catch(error){if(signal?.aborted)throw error;return null;}
  if(response.status!==200)return null;
  const hitKind=response.headers.get('x-hypit-cache-kind')==='approx'?'approx':'exact';
  const cachedDensity=Number(response.headers.get('x-hypit-cache-density'))||density;
  const cachedNum=response.headers.get('x-hypit-cache-time-num')||meta.timeNum;
  const cachedDen=response.headers.get('x-hypit-cache-time-den')||meta.timeDen;
  const cachedSec=Number(response.headers.get('x-hypit-cache-time-sec'));
  const blob=await response.blob();
  signal?.throwIfAborted();
  const bitmap=await createImageBitmap(blob);
  try{
    signal?.throwIfAborted();
    comp.hydrateCachedFrame({
      bucketKey:meta.bucketKey,
      isStatic:meta.isStatic,
      timeNum:cachedNum,
      timeDen:cachedDen,
      timeSec:Number.isFinite(cachedSec)?cachedSec:meta.timeSec,
      density:cachedDensity,
      width:bitmap.width,
      height:bitmap.height,
    },bitmap,density,presentToScreen);
  }finally{
    bitmap.close();
  }
  return {hit:hitKind,source:'l2',cachedDensity,provisional:false,cached:true};
}
async function presentFrame(frame,options,signal,playing,presentToScreen=true){
  assertFrame(frame);
  const density=options?.density??1;
  const policy=samplingPolicyFor(options,playing);
  const comp=getCompositor();
  if(!presentToScreen){
    const exactPolicy={...policy,temporalToleranceSec:0,allowLowerDensityFallback:false};
    if(comp.hasExactCached(frame,density,exactPolicy))return {hit:'exact',cached:true,provisional:false};
    const l2Pre=await tryFetchL2Cached(frame,density,exactPolicy,options,signal,false);
    if(l2Pre&&l2Pre.hit==='exact')return l2Pre;
  }else if(policy.mode!=='draft'&&policy.mode!=='delivery'){
    const cachedHit=comp.tryPresentCached(frame,density,policy);
    if(cachedHit){
      if(cachedHit.hit==='exact'||policy.mode==='realtime'||policy.mode==='scrub'){
        return cachedHit;
      }
      // In paused mode, an approx hit has already been blitted immediately (<0.1ms); continue to refine with exact frame.
    }else{
      const l2Hit=await tryFetchL2Cached(frame,density,policy,options,signal,true);
      if(l2Hit&&(l2Hit.hit==='exact'||policy.mode==='realtime'||policy.mode==='scrub')){
        return l2Hit;
      }
    }
  }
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
    if(presentToScreen)warmDecoder(frame,options);
    await waitForFrame(Promise.all(frameEvents(frame,signal)),signal);
    await Promise.all([decodeImages(frame,signal),document.fonts.ready]);
    signal.throwIfAborted();
    checkVisual();
    const rendered=await comp.renderFrame(frame,signal,density,policy,presentToScreen);
    if(rendered?.l2Meta&&rendered?.l2BlobPromise&&options?.l2CacheBase){
      enqueueL2Write(options.l2CacheBase,rendered.l2Meta,rendered.l2BlobPromise);
    }
    return rendered;
  }finally{
    for(const value of prepared){
      if(value.release){
        if(value.entry.currentFrameSource===value.source)value.entry.currentFrameSource=null;
        value.release();
      }
    }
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
  lastCapturedStaticKey=null;
  lastCapturedTransparent=null;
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
    if(update.document.lutTables!==undefined){compositor?.clearTables();lutTables=structuredClone(state.document.lutTables);}
    if(Object.keys(update.styles.upsert).length||update.styles.remove.length){
      installStyles();
      if(sharedStyleChanged)compositor?.invalidateAllLeaves();
      else for(const id of changedStyles)compositor?.invalidateLeaf(id);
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
  if(update.document.lutTables!==undefined){compositor?.clearTables();lutTables=structuredClone(state.document.lutTables);}
  videos=sourcePlans.map(plan=>{
    const old=oldVideos.get(plan.id);
    if(old&&old.element===document.querySelector('[data-hypit-video-source="'+plan.id+'"]')){oldVideos.delete(plan.id);if(!same(old.frames,plan.frames))old.preparedUrl=undefined;return Object.assign(old,plan);}
    return createVideo(plan);
  });
  videosById=new Map(videos.map(entry=>[entry.id,entry]));
  for(const entry of oldVideos.values()){pauseVideo(entry);releaseDecoder(entry);if(entry.preparedObjectUrl)URL.revokeObjectURL(entry.preparedObjectUrl);}
  installStyles();
  installTransforms(previousTransforms);
  contributions=[...document.querySelectorAll('[data-hypit-element-id]')].map(element=>({element,spans:spans(element)}));
  contributionAt=indexFrameWork(contributions);visibleContributions=new Set();
  for(const {element} of contributions)element.style.display='none';
  refreshPictureGeometry();
  renderEntries=entries.map(entry=>({entry,spans:spans(document.getElementById(entry.id))}));
  renderAt=indexFrameWork(renderEntries);
  for(const id of shells.keys())compositor?.invalidateLeaf(id);
  for(const id of changedStyles)compositor?.invalidateLeaf(id);
  compositor?.pruneLive(seen,new Set(videos.map(entry=>entry.id)));
  installedRevision=update.revision;
  return {revision:installedRevision};
}
let captureController;
let lastCapturedStaticKey=null;
let lastCapturedTransparent=null;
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
  const results=await Promise.allSettled([
    ...frameEvents(frame,signal).map(value=>waitForFrame(value,signal)),
    ...videos.map(entry=>drawSourceFrame(entry,frame,signal))
  ]);
  signal.throwIfAborted();
  const failed=results.find(result=>result.status==='rejected');
  if(failed)throw failed.reason;
  await waitForFrame(Promise.all([decodeImages(frame,signal),document.fonts.ready]),signal);
  signal.throwIfAborted();
  checkVisual();
}
window.__hypitFrameProgram={
  get frameCount(){return state.frameCount},prepare,
  get revision(){return installedRevision},update:applyProgramUpdate,
  getGpuInfo(){return getCompositor().getGpuInfo();},
  pausePlayback(){for(const entry of videos)pauseVideo(entry);},
  seekFrame(frame,options,signal){return presentFrame(frame,options,signal,false,true);},
  playFrame(frame,options,signal){return presentFrame(frame,options,signal,true,true);},
  preRenderFrame(frame,options,signal){return presentFrame(frame,{...options,policyMode:'render-locked'},signal,false,false);},
  getCacheCoverage(options){return getCompositor().getCacheCoverage(options?.density??1,samplingPolicyFor(options,true));},
  clearFrameCache(){compositor?.clearFrameCache();},
  cancelFrame(){captureController?.abort(new DOMException('HTML frame demand cancelled.','AbortError'));},
  async applyFrame(frame,options){
    assertFrame(frame);
    const controller=new AbortController();
    captureController=controller;
    const signal=controller.signal;
    try{
      await prepareFrameForCapture(frame,signal);
      await getCompositor().renderFrame(frame,signal,options?.density??1);
    }finally{
      if(captureController===controller)captureController=undefined;
    }
  },
  async captureFrameTo(frame,uploadUrl,transparent){
    assertFrame(frame);
    const controller=new AbortController();
    captureController=controller;
    const signal=controller.signal;
    try{
      const comp=getCompositor();
      const staticKey=comp.staticSignatureAt(frame);
      if(staticKey!==null&&staticKey===lastCapturedStaticKey&&lastCapturedTransparent===Boolean(transparent)
        &&activeRenders(frame).length===0&&!videos.some(entry=>entry.frames[frame]!=null)){
        return {repeated:true,width:state.canvas.width,height:state.canvas.height};
      }
      await prepareFrameForCapture(frame,signal);
      const {pixels,width,height}=await comp.renderFrameRgba(frame,signal,Boolean(transparent));
      signal.throwIfAborted();
      const response=await fetch(uploadUrl,{
        method:'POST',
        headers:{'content-type':'application/octet-stream'},
        body:pixels,
        signal,
      });
      if(!response.ok)throw new Error('Failed to upload captured frame '+frame+' ('+response.status+').');
      lastCapturedStaticKey=staticKey;
      lastCapturedTransparent=Boolean(transparent);
      return {repeated:false,width,height};
    }finally{
      if(captureController===controller)captureController=undefined;
    }
  }
};`;
