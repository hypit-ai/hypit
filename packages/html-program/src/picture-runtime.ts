import { pictureSpaceRuntime } from "./picture-space-runtime.js";
import { drawablePictureRuntime } from "./drawable-picture-runtime.js";
import { rgbTransferRuntime } from "./rgb-transfer-runtime.js";

export const htmlPictureRuntime = `
let entries=state.document.entries;
let setups=state.document.setups;
const setupFactories=new Map();
let controlPlans=state.document.controlPlans;
let outputFrames=state.document.outputFrames;
const programmeFrameAt=index=>outputFrames===null?index:outputFrames[index];
const grainFrameAt=index=>Number((BigInt(programmeFrameAt(index))*24n*BigInt(state.frameRate.denominator)/BigInt(state.frameRate.numerator))&0xffffffffn);
let sampleIndices=outputFrames===null?null:new Map(outputFrames.map((frame,index)=>[frame,index]));
let sourcePlans=state.sources;
const failures=[];
let drawableVisualAssets=state.document.drawableVisualAssets;
let rgbTransfers=state.document.transfers;
let lutTables=structuredClone(state.document.lutTables);
${rgbTransferRuntime}
${drawablePictureRuntime}
${pictureSpaceRuntime}
const seconds=value=>Number(value.ticks)*value.timeBase.numerator/value.timeBase.denominator;
let preparedSourceFrameBase;
Object.defineProperty(window,'__hypitUsePreparedSourceFrames',{configurable:false,writable:false,value:base=>{if(typeof base!=='string'||base.length===0)throw new Error('Prepared Source Frame base is invalid.');preparedSourceFrameBase=base.replace(/\\\/$/u,'');}});
const spans=element=>(element.dataset.hypitSpans||'').split(',').filter(Boolean).map(value=>{const [start,end]=value.split(':').map(Number);return{start,end}});
let contributions=[...document.querySelectorAll('[data-hypit-spans]')].map(element=>({element,spans:spans(element)}));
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
      resource:id=>drawableImageURLs.get(entry.resources[id])??entry.resources[id]
    };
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
    return Object.assign(runtime,{root,render,dispose});
  }catch(error){
    dispose();
    failures.push(error);
    return undefined;
  }
};
function createVideo(plan){
  const element=document.querySelector('[data-hypit-video-source="'+plan.id+'"]');
  const slot=element.parentElement.querySelector(':scope>[data-hypit-decoded-media-slot]');
  const image=document.createElement('img');image.dataset.hypitSourceFrameImage=plan.id;
  image.style.cssText='position:absolute;inset:0;width:100%;height:100%;object-fit:inherit;object-position:inherit;pointer-events:none;display:none';
  slot.append(image);return{...plan,element,image};
}
let videos=sourcePlans.map(createVideo);
const selected=(element,selection)=>{if(selection===undefined)return true;const values=spans(element.closest('[data-hypit-spans]')||element);return values.some(left=>selection.some(right=>left.start<right.endFrameExclusive&&right.startFrame<left.end));};
const activate=selection=>{for(const element of document.querySelectorAll('[data-hypit-artifact-src]')){if(!selected(element,selection)||preparedSourceFrameBase!==undefined&&element.hasAttribute('data-hypit-video-source'))continue;element.src=element.dataset.hypitArtifactSrc;element.removeAttribute('data-hypit-artifact-src');}};
async function drawSourceFrame(entry,frame,signal){
  signal.throwIfAborted();
  const sample=entry.frames[frame];
  if(sample==null){entry.element.style.display='none';entry.image.style.display='none';return;}
  if(preparedSourceFrameBase===undefined){
    entry.image.style.display='none';entry.element.style.display='block';
    if(entry.element.hasAttribute('src'))await seekVideo(entry.element,seconds(sample.position),signal);
    return;
  }
  entry.element.style.display='none';entry.image.style.display='block';
  const url=preparedSourceFrameBase+'/'+encodeURIComponent(entry.id)+'/'+frame+'.png';
  if(entry.preparedUrl===url&&entry.image.complete&&entry.image.naturalWidth>0)return;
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
  if(drawableVisualAssets.length)await prepareDrawableVisuals(element=>selected(element,selection));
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
  if(selection===undefined||selection.length>0)activeRenders(firstFrame);
  checkVisual();
}
const inFrame=(spans,frame)=>spans.some(span=>frame>=span.start&&frame<span.end);
let drawableCoverage=drawableCanvases.map(canvas=>{
  const coverage=[];
  for(let element=canvas;element;element=element.parentElement){
    if(element.hasAttribute('data-hypit-spans'))coverage.push(spans(element));
  }
  return coverage;
});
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
  if(entry.sourceTimes===undefined){const value=entry.render(programmeFrameAt(frame));const geometry=pictureGeometry.get(entry.id);if(geometry?.geometry.kind==='effect'&&geometry.geometry.spatial==='render'){applySpatialState(geometry,value);pictureBounds(entry.id);}return;}
  const sourceTime=entry.sourceTimes[frame];
  if(sourceTime!==undefined)entry.render(readTime(sourceTime));
}
function waitForFrame(value,signal){
  return new Promise((resolve,reject)=>{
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
const paint=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));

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
  return Promise.all(images.filter(element=>inFrame(spans(element.closest('[data-hypit-spans]')||element),frame))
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
function startDecoder(entry){
  if(entry.element.hasAttribute('src'))return;
  entry.element.style.display='none';
  entry.element.src=entry.element.dataset.hypitArtifactSrc;
}
async function prepareSeekSource(entry,frame,options,signal){
  const sample=entry.frames[frame];
  if(sample===null)return;
  if(options.nativeSources.includes(entry.id)&&sample.side==='after'&&!entry.nativeFailed){
    startDecoder(entry);
    try{
      await seekVideo(entry.element,seconds(sample.position),signal);
      return {entry,source:entry.element,width:entry.element.videoWidth,height:entry.element.videoHeight};
    }catch(error){
      signal.throwIfAborted();
      entry.nativeFailed=true;
      releaseDecoder(entry);
    }
  }
  const response=await fetch(options.frameBase+'/'+encodeURIComponent(entry.id)+'/'+frame+'.png',{signal});
  if(!response.ok)throw new Error('Cannot read preview source '+entry.id+' at frame '+frame+'.');
  const source=await createImageBitmap(await response.blob());
  return {entry,source,width:source.width,height:source.height,release:()=>source.close()};
}
function showSeekSource({entry,source,width,height}){
  if(!entry.canvas){
    entry.canvas=document.createElement('canvas');
    entry.canvas.style.cssText='position:absolute;inset:0;width:100%;height:100%;object-fit:inherit;object-position:inherit;pointer-events:none';
    entry.image.parentElement.append(entry.canvas);
  }
  if(entry.canvas.width!==width)entry.canvas.width=width;
  if(entry.canvas.height!==height)entry.canvas.height=height;
  entry.element.style.display='none';
  entry.canvas.style.display='block';
  const context=entry.canvas.getContext('2d');
  context.clearRect(0,0,width,height);
  context.drawImage(source,0,0);
}
// Keep a few previously visible decoders warm for repeated seeks across cuts.
const idleDecoders=new Set();
const idleDecoderLimit=4;
function releaseDecoder(entry){
  idleDecoders.delete(entry);
  entry.warming?.controller.abort();
  entry.warming=undefined;
  if(!entry.element.hasAttribute('src'))return;
  entry.element.removeAttribute('src');
  entry.element.load();
}
function warmDecoder(frame,options){
  let warm;
  let nextFrame=frame+options.lookAhead+1;
  for(const entry of videos){
    if(entry.frames[frame]!==null||entry.nativeFailed||!options.nativeSources.includes(entry.id))continue;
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
        startDecoder(entry);
        const controller=new AbortController();
        entry.warming={frame:nextFrame,controller};
        void seekVideo(entry.element,seconds(entry.frames[nextFrame].position),controller.signal).catch(()=>{});
      }
    }else if(entry.element.hasAttribute('src')){
      entry.warming?.controller.abort();
      entry.warming=undefined;
      idleDecoders.add(entry);
    }
    if(entry.canvas){entry.canvas.width=0;entry.canvas.height=0;}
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
  if(rate>=.25&&rate<=4&&options.nativeSources.includes(entry.id)&&!entry.nativeFailed){
    const element=entry.element;
    entry.warming?.controller.abort();
    entry.warming=undefined;
    startDecoder(entry);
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
  if(!value.video){showSeekSource(value);return;}
  const {entry,frame,rate}=value;
  const element=entry.element;
  if(entry.canvas)entry.canvas.style.display='none';
  element.style.display='block';
  if(Math.abs(element.playbackRate-rate)>.0001)element.playbackRate=rate;
  entry.liveFrame=frame;
  if(element.paused)void element.play().catch(()=>{
    if(entry.liveFrame!==undefined)entry.nativeFailed=true;
  });
}
async function presentFrame(frame,options,signal,playing){
  assertFrame(frame);
  const prepared=[];
  try{
    if(drawableVisualAssets.length)await prepareDrawableVisuals(element=>inFrame(spans(element),frame));
    const results=await Promise.allSettled([
      decodeImages(frame,signal),
      ...videos.map(async entry=>{
        const value=await (playing ? preparePlayingSource(entry,frame,options,signal) : prepareSeekSource(entry,frame,options,signal));
        if(value)prepared.push(value);
      })
    ]);
    signal.throwIfAborted();
    const failed=results.find(result=>result.status==='rejected');
    if(failed)throw failed.reason;
    showFrame(frame);
    for(const value of prepared)showPlayingSource(value);
    for(const entry of activeRenders(frame))renderEntry(entry,frame);
    warmDecoder(frame,options);
    await waitForFrame(Promise.all(frameEvents(frame,signal)),signal);
    await Promise.all([decodeImages(frame,signal),document.fonts.ready]);
    if(drawableCanvases.length)await paintDrawablePictures(frame,signal);
    if(!playing)await paint();
    signal.throwIfAborted();
    checkVisual();
    await publishFrame(signal);
  }finally{
    for(const value of prepared)value.release?.();
  }
}
let installedRevision=0;
const presentation=document.getElementById('hypit-presentation');
const workspace=document.getElementById('hypit-workspace');
const scene=document.getElementById('hypit-scene');
function publishFrame(signal){
  signal?.throwIfAborted();
  const context=workspace.getContext('2d');
  if(typeof workspace.requestPaint!=='function'||typeof context?.drawElementImage!=='function'){
    throw new Error('Picture presentation requires HTML-in-Canvas.');
  }
  const {width,height,background}=state.canvas;
  if(workspace.width!==width)workspace.width=width;
  if(workspace.height!==height)workspace.height=height;
  return new Promise((resolve,reject)=>{
    const abort=()=>{workspace.removeEventListener('paint',paint);reject(signal.reason);};
    const paint=()=>{
      signal?.removeEventListener('abort',abort);
      try{
        signal?.throwIfAborted();
        context.clearRect(0,0,width,height);
        context.fillStyle=background;context.fillRect(0,0,width,height);
        context.drawElementImage(scene,0,0,width,height,{preserveElementGeometry:true});
        // The working tree and intermediate rasters are never the displayed frame.
        // Publish only after all asynchronous input and compositing work has succeeded.
        signal?.throwIfAborted();
        if(presentation.width!==width)presentation.width=width;
        if(presentation.height!==height)presentation.height=height;
        const front=presentation.getContext('2d');
        front.globalCompositeOperation='copy';front.drawImage(workspace,0,0);
        front.globalCompositeOperation='source-over';
        resolve();
      }catch(error){reject(error);}
    };
    workspace.addEventListener('paint',paint,{once:true});
    signal?.addEventListener('abort',abort,{once:true});
    workspace.requestPaint();
  });
}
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
    'html,body{margin:0;width:'+width+'px;height:'+height+'px;overflow:hidden;background:transparent}*{box-sizing:border-box}#hypit-program{position:relative;width:100%;height:100%;overflow:hidden}#hypit-presentation{display:block;width:100%;height:100%}#hypit-workspace,#hypit-scene{position:relative;width:'+width+'px;height:'+height+'px;overflow:hidden}';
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
    &&Object.keys(update.document).every(key=>key==='lutTables')&&!entries.some(changedSetupStyle)){
    const styles={...state.document.styles,...update.styles.upsert};
    for(const id of update.styles.remove)delete styles[id];
    state={...state,document:{...state.document,...update.document,styles,transfers,transforms}};
    rgbTransfers=state.document.transfers;
    if(update.document.lutTables!==undefined){pictureRgbRenderer?.clearTables();lutTables=structuredClone(state.document.lutTables);}
    if(Object.keys(update.styles.upsert).length||update.styles.remove.length)installStyles();
    installTransforms(previousTransforms);
    installedRevision=update.revision;
    return {revision:installedRevision};
  }
  const nodes={...state.document.nodes,...update.nodes.upsert};
  for(const id of update.nodes.remove)delete nodes[id];
  const styles={...state.document.styles,...update.styles.upsert};
  for(const id of update.styles.remove)delete styles[id];
  const next={...state,...update.state,document:{...state.document,...update.document,nodes,styles,transfers,transforms}};
  const seen=new Set();
  const validate=id=>{if(seen.has(id)||!nodes[id])throw new Error('Invalid HTML node reference '+id);seen.add(id);for(const child of nodes[id].children)validate(child);};
  validate(next.document.root);
  if(seen.size!==Object.keys(nodes).length)throw new Error('Unreachable HTML nodes.');
  const oldEntries=new Map(entries.map(entry=>[entry.id,entry]));
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const replace=new Set(Object.keys(update.nodes.upsert));
  for(const entry of next.document.entries){
    const old=oldEntries.get(entry.id);
    if(changedSetupStyle(entry)||!old||!same(old.data,entry.data)||!same(old.resources,entry.resources)
      ||!same(old.reference,entry.reference)||setups[old?.setup]!==next.document.setups[entry.setup]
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
  outputFrames=state.document.outputFrames;sampleIndices=outputFrames===null?null:new Map(outputFrames.map((frame,index)=>[frame,index]));
  sourcePlans=state.sources;drawableVisualAssets=state.document.drawableVisualAssets;
  rgbTransfers=state.document.transfers;
  if(update.document.lutTables!==undefined){pictureRgbRenderer?.clearTables();lutTables=structuredClone(state.document.lutTables);}
  videos=sourcePlans.map(plan=>{
    const old=oldVideos.get(plan.id);
    if(old&&old.element===document.querySelector('[data-hypit-video-source="'+plan.id+'"]')){oldVideos.delete(plan.id);if(!same(old.frames,plan.frames))old.preparedUrl=undefined;return Object.assign(old,plan);}
    return createVideo(plan);
  });
  for(const entry of oldVideos.values()){pauseVideo(entry);releaseDecoder(entry);if(entry.preparedObjectUrl)URL.revokeObjectURL(entry.preparedObjectUrl);}
  installStyles();
  installTransforms(previousTransforms);
  contributions=[...document.querySelectorAll('[data-hypit-spans]')].map(element=>({element,spans:spans(element)}));
  contributionAt=indexFrameWork(contributions);visibleContributions=new Set();
  for(const {element} of contributions)element.style.display='none';
  refreshDrawableIndex();
  refreshPictureGeometry();
  drawableCoverage=drawableCanvases.map(canvas=>{const coverage=[];for(let element=canvas;element;element=element.parentElement)if(element.hasAttribute('data-hypit-spans'))coverage.push(spans(element));return coverage;});
  renderEntries=entries.map(entry=>({entry,spans:spans(document.getElementById(entry.id))}));
  renderAt=indexFrameWork(renderEntries);
  const liveURLs=new Set(drawableVisualAssets.flatMap(entry=>entry.urls));
  for(const [url,objectURL] of drawableImageURLs)if(!liveURLs.has(url)){URL.revokeObjectURL(objectURL);drawableImageURLs.delete(url);drawableImageLoads.delete(url);}
  failures.length=0;
  installedRevision=update.revision;
  return {revision:installedRevision};
}
let captureController;
window.__hypitFrameProgram={
  get frameCount(){return state.frameCount},prepare,
  get revision(){return installedRevision},update:applyProgramUpdate,
  pausePlayback(){for(const entry of videos)pauseVideo(entry);},
  seekFrame(frame,options,signal){return presentFrame(frame,options,signal,false);},
  playFrame(frame,options,signal){return presentFrame(frame,options,signal,true);},
  cancelFrame(){captureController?.abort(new DOMException('HTML frame demand cancelled.','AbortError'));},
  async applyFrame(frame){
    assertFrame(frame);
    const controller=new AbortController();
    captureController=controller;
    const signal=controller.signal;
    try{
      showFrame(frame);
      if(drawableVisualAssets.length)await prepareDrawableVisuals(element=>inFrame(spans(element),frame));
      signal.throwIfAborted();
      await waitForFrame(Promise.all([decodeImages(frame,signal),document.fonts.ready]),signal);
      signal.throwIfAborted();
      for(const entry of activeRenders(frame))renderEntry(entry,frame);
      const results=await Promise.allSettled([
        ...frameEvents(frame,signal).map(value=>waitForFrame(value,signal)),
        ...videos.map(entry=>drawSourceFrame(entry,frame,signal))
      ]);
      signal.throwIfAborted();
      const failed=results.find(result=>result.status==='rejected');
      if(failed)throw failed.reason;
      await waitForFrame(Promise.all([decodeImages(frame,signal),document.fonts.ready]),signal);
      if(drawableCanvases.length)await paintDrawablePictures(frame,signal);
      await waitForFrame(paint(),signal);
      signal.throwIfAborted();
      checkVisual();
      await publishFrame(signal);
    }finally{
      if(captureController===controller)captureController=undefined;
    }
  }
};`;
