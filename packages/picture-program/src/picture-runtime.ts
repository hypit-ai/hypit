import { createDisplaySurface } from "./browser/display-surface.js";
import { createWebCodecsExporter } from "./browser/webcodecs-exporter.js";
import { createWebCodecsVideoPool } from "./browser/webcodecs-video-pool.js";
import { htmlLeafRasterizerRuntime } from "./html-leaf-rasterizer.js";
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
const seconds=value=>Number(value.ticks)*value.timeBase.numerator/value.timeBase.denominator;
function exactTimeFromSeconds(sec){
  const base=1000000;
  return Object.freeze({ticks:String(Math.round(Math.max(0,sec)*base)),timeBase:Object.freeze({numerator:1,denominator:base})});
}
function nearestSlot(pf){
  if(outputFrames===null){
    return Math.max(0,Math.min(state.frameCount-1,Math.round(pf)));
  }
  const rounded=Math.round(pf);
  const exact=sampleIndices.get(rounded);
  if(exact!==undefined)return exact;
  let lo=0,hi=outputFrames.length-1;
  while(lo<hi){
    const mid=(lo+hi)>>1;
    if(outputFrames[mid]<pf)lo=mid+1;
    else hi=mid;
  }
  if(lo>0&&Math.abs(outputFrames[lo-1]-pf)<=Math.abs(outputFrames[lo]-pf))return lo-1;
  return lo;
}
function sampleControlPlanValue(values,frame){
  if(sampleIndices===null){
    const clamped=Math.max(0,Math.min(values.length-1,frame));
    const f0=Math.floor(clamped);
    const f1=Math.min(values.length-1,Math.ceil(clamped));
    const v0=values[f0];
    const v1=values[f1];
    if(f0===f1||!v0||!v1)return v0??undefined;
    const frac=clamped-f0;
    const s0=seconds(v0),s1=seconds(v1);
    return exactTimeFromSeconds(s0+(s1-s0)*frac);
  }
  const f0=Math.floor(frame),f1=Math.ceil(frame);
  const i0=sampleIndices.get(f0);
  const i1=sampleIndices.get(f1);
  if(i0!==undefined&&i1!==undefined){
    const v0=values[i0],v1=values[i1];
    if(f0===f1||!v0||!v1)return v0??undefined;
    const frac=frame-f0;
    const s0=seconds(v0),s1=seconds(v1);
    return exactTimeFromSeconds(s0+(s1-s0)*frac);
  }
  if(i0!==undefined)return values[i0]??undefined;
  if(i1!==undefined)return values[i1]??undefined;
  return values[nearestSlot(frame)]??undefined;
}
let sourcePlans=state.sources;
const failures=[];
let rgbTransfers=state.document.transfers;
let lutTables=structuredClone(state.document.lutTables);
${pictureSpaceRuntime}
${htmlLeafRasterizerRuntime}
${pictureCompositorRuntime}
const supportsHtmlInCanvas=typeof HTMLCanvasElement!=='undefined'
  &&typeof HTMLCanvasElement.prototype.requestPaint==='function'
  &&typeof HTMLCanvasElement.prototype.getElementImageDefaultSize==='function';
let hicPaintEpoch=0;
let hicPaintedEpoch=-1;
let hicFrameToken=0;
let hicPaintedFrameToken=-1;
let hicPaintedCanvas=null;
const hicOrigStyles=new WeakMap();
const getHicFrameToken=()=>hicFrameToken;
function mountHtmlInCanvasScene(){
  if(!supportsHtmlInCanvas)return;
  const pres=document.getElementById('hypit-presentation');
  const scene=document.getElementById('hypit-scene');
  if(!pres||!scene)return;
  if(pres.getAttribute('content')!=='drawable')pres.setAttribute('content','drawable');
  if(scene.parentElement!==pres)pres.appendChild(scene);
}
function saveHicOrigStyles(el){
  if(!hicOrigStyles.has(el)){
    hicOrigStyles.set(el,{
      position:el.style.position||'',
      left:el.style.left||'',
      top:el.style.top||'',
      width:el.style.width||'',
      height:el.style.height||'',
    });
  }
}
function restoreHicOrigStyles(el,includeBox){
  const orig=hicOrigStyles.get(el);
  if(!orig)return;
  el.style.position=orig.position;
  el.style.left=orig.left;
  el.style.top=orig.top;
  if(includeBox){
    el.style.width=orig.width;
    el.style.height=orig.height;
    hicOrigStyles.delete(el);
  }
}
function unwrapDrawableTargets(){
  if(!supportsHtmlInCanvas)return;
  for(const wrap of [...document.querySelectorAll('[data-hypit-hic-wrap]')]){
    const child=wrap.firstElementChild;
    if(child){
      restoreHicOrigStyles(child,true);
      child.removeAttribute('drawable');
      wrap.replaceWith(child);
    }else{
      wrap.remove();
    }
  }
  const scene=document.getElementById('hypit-scene');
  if(scene){
    for(const el of scene.querySelectorAll('[drawable]')){
      el.removeAttribute('drawable');
      restoreHicOrigStyles(el,true);
    }
  }
}
function ensureDrawableTarget(nodeId,el,refW,refH,padL,padT,padR,padB){
  mountHtmlInCanvasScene();
  saveHicOrigStyles(el);
  const hasPad=(padL|padT|padR|padB)>0;
  const totalW=refW+padL+padR;
  const totalH=refH+padT+padB;
  let layoutChanged=false;
  if(!hasPad){
    if(el.parentElement&&el.parentElement.dataset?.hypitHicWrap===nodeId){
      const wrap=el.parentElement;
      restoreHicOrigStyles(el,false);
      wrap.replaceWith(el);
      layoutChanged=true;
    }
    if(!el.hasAttribute('drawable')){el.setAttribute('drawable','');layoutChanged=true;}
    if(el.style.width!==refW+'px'){el.style.width=refW+'px';layoutChanged=true;}
    if(el.style.height!==refH+'px'){el.style.height=refH+'px';layoutChanged=true;}
    if(layoutChanged)hicPaintEpoch+=1;
    return {target:el,layoutChanged};
  }
  if(el.hasAttribute('drawable')){el.removeAttribute('drawable');layoutChanged=true;}
  let wrap=el.parentElement&&el.parentElement.dataset?.hypitHicWrap===nodeId?el.parentElement:null;
  if(!wrap){
    wrap=document.createElement('div');
    wrap.dataset.hypitHicWrap=nodeId;
    wrap.setAttribute('drawable','');
    wrap.style.cssText='position:relative;display:block;box-sizing:border-box;overflow:visible;margin:0;pointer-events:none';
    el.replaceWith(wrap);
    wrap.appendChild(el);
    layoutChanged=true;
  }
  const padCss=padT+'px '+padR+'px '+padB+'px '+padL+'px';
  if(wrap.style.padding!==padCss){wrap.style.padding=padCss;layoutChanged=true;}
  if(wrap.style.width!==totalW+'px'){wrap.style.width=totalW+'px';layoutChanged=true;}
  if(wrap.style.height!==totalH+'px'){wrap.style.height=totalH+'px';layoutChanged=true;}
  if(wrap.style.display!=='block'){wrap.style.display='block';layoutChanged=true;}
  if(el.style.position!=='relative'){el.style.position='relative';layoutChanged=true;}
  if(el.style.left!=='0px'){el.style.left='0px';layoutChanged=true;}
  if(el.style.top!=='0px'){el.style.top='0px';layoutChanged=true;}
  if(el.style.width!==refW+'px'){el.style.width=refW+'px';layoutChanged=true;}
  if(el.style.height!==refH+'px'){el.style.height=refH+'px';layoutChanged=true;}
  if(layoutChanged)hicPaintEpoch+=1;
  return {target:wrap,layoutChanged};
}
function waitDrawablePaint(canvas,frameToken,layoutChanged,signal){
  if(!layoutChanged&&hicPaintedCanvas===canvas&&hicPaintedFrameToken===frameToken&&hicPaintedEpoch===hicPaintEpoch){
    return Promise.resolve();
  }
  if(hicPaintedEpoch===hicPaintEpoch)hicPaintEpoch+=1;
  const targetEpoch=hicPaintEpoch;
  return new Promise((resolve,reject)=>{
    let done=false;
    const cleanup=()=>{
      canvas.removeEventListener('paint',onPaint);
      signal?.removeEventListener('abort',onAbort);
    };
    const finish=()=>{
      if(done)return;
      done=true;
      cleanup();
      hicPaintedEpoch=targetEpoch;
      hicPaintedFrameToken=frameToken;
      hicPaintedCanvas=canvas;
      resolve();
    };
    const onPaint=()=>finish();
    const onAbort=()=>{
      if(done)return;
      done=true;
      cleanup();
      reject(signal.reason);
    };
    if(signal?.aborted){onAbort();return;}
    signal?.addEventListener('abort',onAbort,{once:true});
    canvas.addEventListener('paint',onPaint,{once:true});
    try{canvas.requestPaint();}catch{}
    requestAnimationFrame(()=>requestAnimationFrame(finish));
  });
}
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
const isOpaqueOrigin=self.origin==='null';
const opaquePictureBlobUrls=new Map();
const normalizeResourceUrl=url=>{try{return new URL(url,document.baseURI).href;}catch{return url;}};
const resolveOpaquePictureUrl=url=>{
  if(typeof url!=='string'||url.length===0||!isOpaqueOrigin||url.startsWith('blob:')||url.startsWith('data:'))return Promise.resolve(url);
  const key=normalizeResourceUrl(url);
  let record=opaquePictureBlobUrls.get(key);
  if(record===undefined){
    record={blobUrl:undefined,revoked:false,promise:null};
    record.promise=fetch(key,{mode:'cors'}).then(response=>{
      if(!response.ok)throw new Error('HTTP '+response.status);
      return response.blob();
    }).then(blob=>{
      const blobUrl=URL.createObjectURL(blob);
      if(record.revoked){URL.revokeObjectURL(blobUrl);return url;}
      record.blobUrl=blobUrl;
      return blobUrl;
    }).catch(()=>{
      if(opaquePictureBlobUrls.get(key)===record)opaquePictureBlobUrls.delete(key);
      return url;
    });
    opaquePictureBlobUrls.set(key,record);
  }
  return record.promise;
};
const pruneOpaquePictureBlobUrls=()=>{
  if(opaquePictureBlobUrls.size===0)return;
  const live=new Set();
  for(const entry of entries){
    if(entry.resources){for(const u of Object.values(entry.resources))if(typeof u==='string')live.add(normalizeResourceUrl(u));}
  }
  for(const [key,record] of opaquePictureBlobUrls){
    if(!live.has(key)){
      record.revoked=true;
      if(record.blobUrl!==undefined)URL.revokeObjectURL(record.blobUrl);
      opaquePictureBlobUrls.delete(key);
    }
  }
};
const componentLabel=entry=>{
  const root=entry?.root??document.getElementById(entry?.id);
  const raw=root?.dataset?.hypitElementId||entry?.id||'unknown';
  return raw;
};
const formatComponentError=(entry,stage,error,frame)=>{
  if(error&&typeof error==='object'&&(error.name==='AbortError'||error.code==='GPU_DEVICE_LOST'||error.__hypitComponentAttributed))return error;
  const label=componentLabel(entry);
  const rawMessage=error instanceof Error?error.message:String(error);
  const framePart=typeof frame==='number'&&Number.isFinite(frame)?' at frame '+Math.round(frame):'';
  const wrapped=new Error('Component '+label+' failed during '+stage+framePart+': '+rawMessage,{cause:error});
  wrapped.__hypitComponentAttributed=true;
  return wrapped;
};
const prepareRender=entry=>{
  const root=document.getElementById(entry.id);
  const lifetime=new AbortController(),releases=[];
  const dispose=()=>{lifetime.abort();for(const release of releases.splice(0).reverse()){try{release();}catch(error){failures.push(error);}}};
  try{
    const runtime={...entry};
    const resolvedResources=new Map();
    const loadImage=async id=>{
      const rawUrl=entry.resources[id];
      if(typeof rawUrl!=='string'||rawUrl.length===0)throw new Error('Undeclared image resource '+String(id));
      lifetime.signal.throwIfAborted();
      const url=resolvedResources.get(id)??(isOpaqueOrigin?await resolveOpaquePictureUrl(rawUrl):rawUrl);
      lifetime.signal.throwIfAborted();
      const img=new Image();
      img.crossOrigin='anonymous';
      img.decoding='async';
      img.src=url;
      await img.decode();
      lifetime.signal.throwIfAborted();
      return img;
    };
    const context={
      signal:lifetime.signal,onDispose(release){if(typeof release!=="function")throw new Error("Invalid visual release.");releases.push(release);},
      resource:id=>resolvedResources.get(id)??entry.resources[id],
      loadImage,
    };
    if(entry.kind==='canvas'){
      const canvas=root.querySelector('canvas')??root.appendChild(document.createElement('canvas'));
      const initialWidthAttr=canvas.getAttribute('width');
      const initialHeightAttr=canvas.getAttribute('height');
      const nativeGetContext=canvas.getContext.bind(canvas);
      let acquiredGl=null;
      canvas.getContext=(type,...args)=>{
        const ctx=nativeGetContext(type,...args);
        if(ctx&&(type==='webgl2'||type==='webgl'||type==='experimental-webgl'))acquiredGl=ctx;
        return ctx;
      };
      const releaseCanvasContext=()=>{
        const gl=acquiredGl;
        acquiredGl=null;
        try{
          if(gl&&!gl.isContextLost())gl.getExtension('WEBGL_lose_context')?.loseContext();
        }catch{}
        if(canvas.parentNode){
          const fresh=canvas.cloneNode(false);
          if(initialWidthAttr===null)fresh.removeAttribute('width');else fresh.setAttribute('width',initialWidthAttr);
          if(initialHeightAttr===null)fresh.removeAttribute('height');else fresh.setAttribute('height',initialHeightAttr);
          canvas.replaceWith(fresh);
        }
        delete canvas.getContext;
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
          const f=frame===undefined?(runtime.currentFrame??0):frame;
          return sampleControlPlanValue(values,f);
        },
      };
      const installCanvas=prepared=>{
        let setup=setupFactories.get(setups[entry.setup]);
        if(setup===undefined){setup=new Function('canvas','data','context',setups[entry.setup]);setupFactories.set(setups[entry.setup],setup);}
        const handle=setup(canvas,structuredClone(entry.data),Object.freeze({...canvasBaseContext,prepared}));
        let renderFn,seekFn,captureStateFn,restoreStateFn;
        if(typeof handle==='function'){renderFn=handle;}
        else if(handle&&typeof handle==='object'&&typeof handle.render==='function'){
          renderFn=handle.render.bind(handle);
          if(typeof handle.seek==='function')seekFn=handle.seek.bind(handle);
          if(typeof handle.captureState==='function')captureStateFn=handle.captureState.bind(handle);
          if(typeof handle.restoreState==='function')restoreStateFn=handle.restoreState.bind(handle);
          if(typeof handle.dispose==='function')releases.push(()=>handle.dispose());
        }else{
          throw new Error('Canvas visual setup must return a render function or { render, seek?, captureState?, restoreState?, dispose? }.');
        }
        runtime.render=renderFn;
        runtime.seek=seekFn;
        runtime.captureState=captureStateFn;
        runtime.restoreState=restoreStateFn;
        runtime.ready=true;
        runtime.state='ready';
      };
      Object.assign(runtime,{root,canvas,dispose,ready:false,state:'preparing',lastTimeSec:undefined,lastKey:undefined});
      const pictureIds=isOpaqueOrigin&&Array.isArray(entry.pictureResources)?entry.pictureResources:[];
      if(entry.prepare===undefined&&pictureIds.length===0){
        installCanvas(undefined);
        runtime.readyPromise=Promise.resolve();
      }else{
        const resolvePictures=pictureIds.length===0
          ?Promise.resolve()
          :Promise.all(pictureIds.map(async id=>{
            const rawUrl=entry.resources[id];
            if(typeof rawUrl==='string'&&rawUrl.length>0)resolvedResources.set(id,await resolveOpaquePictureUrl(rawUrl));
          }));
        let prep;
        if(entry.prepare!==undefined){
          prep=prepareFactories.get(setups[entry.prepare]);
          if(prep===undefined){prep=new AsyncFunction('data','context',setups[entry.prepare]);prepareFactories.set(setups[entry.prepare],prep);}
        }
        runtime.readyPromise=resolvePictures.then(()=>{
          if(lifetime.signal.aborted)return;
          return prep===undefined?undefined:prep(structuredClone(entry.data),Object.freeze({...canvasBaseContext}));
        }).then(prepared=>{
          if(lifetime.signal.aborted)return;
          installCanvas(prepared);
        },error=>{
          if(!lifetime.signal.aborted){
            const attributed=formatComponentError(entry,'prepare',error);
            runtime.state='failed';
            runtime.ready=true;
            runtime.error=attributed;
            throw attributed;
          }
          throw error;
        });
        runtime.readyPromise.catch(()=>{});
      }
      return runtime;
    }
    const measureLocalRects=(elements)=>{
      const list=[...elements];
      const out=new Map();
      if(list.length===0)return out;
      let m=new DOMMatrix();
      let cur=root;
      while(cur&&cur!==document.body&&cur!==document.documentElement){
        const t=getComputedStyle(cur).transform;
        if(t&&t!=='none')m=new DOMMatrix(t).multiply(m);
        cur=cur.parentElement;
      }
      const inv=new DOMMatrix([m.a,m.b,m.c,m.d,0,0]).inverse();
      const prevTransform=root.style.transform;
      const computedRoot=getComputedStyle(root).transform;
      const appliedInv=Number.isFinite(inv.a)&&(Math.abs(m.a-1)>1e-5||Math.abs(m.b)>1e-5||Math.abs(m.c)>1e-5||Math.abs(m.d-1)>1e-5);
      if(appliedInv)root.style.transform=(computedRoot==='none'?'':computedRoot+' ')+inv.toString();
      try{
        const base=root.getBoundingClientRect();
        for(const el of list){
          const r=el.getBoundingClientRect();
          out.set(el,{x:r.left-base.left,y:r.top-base.top,width:r.width,height:r.height});
        }
      }finally{
        if(appliedInv)root.style.transform=prevTransform;
      }
      return out;
    };
    Object.defineProperties(context,{
      measureLocalRects:{value:measureLocalRects},
      param:{value:(name,frame,fallback)=>evalAnimatedParamOn(runtime,name,frame===undefined?(runtime.currentFrame??0):frame,fallback)},
      paramTangent:{value:(name,frame)=>evalAnimatedParamTangentOn(runtime,name,frame===undefined?(runtime.currentFrame??0):frame)},
      ...(entry.sourceTimes===undefined?{
        reference:{value:entry.reference===undefined?undefined:Object.freeze({...entry.reference})},
        frameRate:{value:state.frameRate.numerator/state.frameRate.denominator},
        controlPosition:{value:(name,frame)=>{
          const indexInPlans=runtime.controls?.[name];
          const values=indexInPlans===undefined?undefined:controlPlans[indexInPlans];
          if(values===undefined)throw new Error('Undeclared Control '+name);
          return sampleControlPlanValue(values,frame);
        }}
      }:{})
    });
    let setup=setupFactories.get(setups[entry.setup]);
    if(setup===undefined){setup=new Function('root','data','context',setups[entry.setup]);setupFactories.set(setups[entry.setup],setup);}
    const handle=setup(root,structuredClone(entry.data),context);
    let renderFn,atlasFn,drawFn;
    if(typeof handle==='function'){renderFn=handle;}
    else if(handle&&typeof handle==='object'&&typeof handle.render==='function'){
      renderFn=handle.render.bind(handle);
      if(typeof handle.atlas==='function')atlasFn=handle.atlas.bind(handle);
      if(typeof handle.draw==='function')drawFn=handle.draw.bind(handle);
      if(typeof handle.dispose==='function')releases.push(()=>handle.dispose());
    }else{
      throw new Error('HTML visual setup must return a render function or { render, atlas?, draw?, dispose? }.');
    }
    return Object.assign(runtime,{
      root,render:renderFn,atlas:atlasFn,draw:drawFn,activeSprites:null,
      dispose,ready:true,state:'ready',readyPromise:Promise.resolve()
    });
  }catch(error){
    dispose();
    const attributed=formatComponentError(entry,'setup',error);
    return Object.assign({id:entry.id,kind:entry.kind,root,dispose,ready:true,state:'failed',error:attributed,readyPromise:Promise.resolve()});
  }
};
function createVideo(plan){
  return {
    ...plan,
    currentFrameSource:null,
    currentFrameOrigin:'normalized',
    activeInterpretation:plan.interpretation,
    hostStreamForcedUrl:undefined,
    preparedUrl:undefined,
  };
}
let videos=sourcePlans.map(createVideo);
let videosById=new Map(videos.map(entry=>[entry.id,entry]));
const selected=(element,selection)=>{if(selection===undefined)return true;const values=spans(element.closest('[data-hypit-element-id]')||element);return values.some(left=>selection.some(right=>left.start<right.endFrameExclusive&&right.startFrame<left.end));};
const activate=selection=>{for(const element of document.querySelectorAll('[data-hypit-artifact-src]')){if(!selected(element,selection))continue;element.src=element.dataset.hypitArtifactSrc;element.removeAttribute('data-hypit-artifact-src');}};
let captureSequentialMode=false;
let fontsDirty=true;
async function ensureFontsReady(signal){
  if(!fontsDirty)return;
  await waitForFrame(document.fonts.ready,signal);
  fontsDirty=false;
}
function effectiveVideoRendition(entry,options){
  const override=options?.sourceRenditions?.[entry.id];
  if(override!==undefined){
    return {
      url:override.url||entry.url,
      transport:override.transport||entry.transport,
      interpretation:override.interpretation||entry.interpretation,
    };
  }
  return {
    url:entry.url,
    transport:entry.transport,
    interpretation:entry.interpretation,
  };
}
async function readVideoFrame(entry,frame,mode,options,signal){
  signal.throwIfAborted();
  const sample=entry.frames[frame];
  if(sample==null)return undefined;
  const rendition=effectiveVideoRendition(entry,options);
  if(rendition.transport==='container-stream'&&videoPool.supported&&rendition.url&&entry.hostStreamForcedUrl!==rendition.url){
    const acquired=await videoPool.decodeAtTime(rendition.url,seconds(sample.position),sample.side,entry.reconstruction??'sided',signal,entry.id,mode);
    if(acquired!==null){
      return {entry,source:acquired.frame,origin:'coded',interpretation:rendition.interpretation,release:acquired.release,tierC:false};
    }
    entry.hostStreamForcedUrl=rendition.url;
  }
  if(preparedSourceFrameBase!==undefined){
    const url=preparedSourceFrameBase+'/'+encodeURIComponent(entry.id)+'/'+frame+'.rgba';
    if(entry.preparedUrl===url&&entry.currentFrameSource&&entry.currentFrameSource.kind==='rgba'){
      return {entry,source:entry.currentFrameSource,origin:'normalized',interpretation:rendition.interpretation,preparedUrl:url,tierC:true};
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
    return {entry,source:{kind:'rgba',width,height,pixels},origin:'normalized',interpretation:rendition.interpretation,preparedUrl:url,tierC:true};
  }
  if(options?.frameBase){
    const frameUrl=options.frameBase+'/'+encodeURIComponent(entry.id)+'/'+frame+'.png';
    const cached=getCachedSourceFrame(frameUrl);
    if(cached)return {entry,source:cached,origin:'normalized',interpretation:rendition.interpretation,tierC:false};
    const response=await fetch(frameUrl,{signal});
    if(!response.ok)throw new Error('Cannot read preview source '+entry.id+' at frame '+frame+'.');
    const source=await createImageBitmap(await response.blob());
    signal.throwIfAborted();
    putCachedSourceFrame(frameUrl,source);
    return {entry,source,origin:'normalized',interpretation:rendition.interpretation,tierC:false};
  }
  throw new Error('Video source '+entry.id+' requires host-frame-stream transport, which is unavailable.');
}
async function prepare(selection){
  const firstFrame=selection?.[0]?.startFrame??0;
  showFrame(firstFrame);
  activate(selection);
  await Promise.all([...document.images].filter(image=>image.hasAttribute('src')).map(image=>image.complete?Promise.resolve():image.decode()));
  document.documentElement.getBoundingClientRect();
  await document.fonts.ready;
  fontsDirty=false;
  for(const face of document.fonts)if(face.status==='error')throw new Error('Cannot load font '+face.family);
  if(selection===undefined||selection.length>0){
    const active=activeRenders(firstFrame);
    await Promise.all(active.filter(entry=>entry.kind==='canvas'&&!entry.ready).map(entry=>entry.readyPromise));
    checkActiveEntries(active);
  }
  try{const comp=await gpuDevice.ensureReady();comp.precompileShaders?.();}catch{}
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
  if(entry.kind==='canvas'||entry.state==='failed')return;
  const pFrame=programmeFrameAt(frame);
  entry.currentFrame=pFrame;
  try{
    if(entry.sourceTimes===undefined){const value=entry.render(pFrame);const geometry=pictureGeometry.get(entry.id);if(geometry?.geometry.kind==='effect'&&geometry.geometry.spatial==='render'){applySpatialState(geometry,value);pictureBounds(entry.id);}return;}
    const sourceTime=entry.sourceTimes[frame];
    if(sourceTime===undefined)return;
    const frozenTime=readTime(sourceTime);
    if(typeof entry.draw==='function'&&typeof entry.atlas==='function'){
      const sprites=entry.draw(frozenTime);
      if(sprites!==null){
        entry.activeSprites=sprites;
        return;
      }
      entry.activeSprites=null;
    }
    entry.render(frozenTime);
  }catch(error){
    throw formatComponentError(entry,'render',error,pFrame);
  }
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
function checkActiveEntries(activeEntries){
  for(const entry of activeEntries){
    if(entry.state==='failed')throw entry.error;
  }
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
  if(indexedImages.length===0&&document.images.length===0)return null;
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
  return pending.length?Promise.all(pending):null;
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
    const rendition=effectiveVideoRendition(item.entry,options);
    if(rendition.transport==='container-stream'&&videoPool.supported&&rendition.url&&item.entry.hostStreamForcedUrl!==rendition.url){
      videoPool.prefetch(rendition.url);
    }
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
void ensureWebGpuDevice().catch(()=>{});
let activeLiveTransforms=null;
function setLiveTransforms(entries){
  activeLiveTransforms=Array.isArray(entries)&&entries.length>0?entries:null;
  gpuDevice.getCurrentCompositor()?.setLiveTransforms?.(activeLiveTransforms);
}
const gpuDevice=(${createDisplaySurface.toString()})({
  getCanvasSize:()=>state.canvas,
  ensureDeviceReady:(signal)=>ensureWebGpuDevice(signal).then(()=>{}),
  isDeviceReady:()=>isWebGpuDeviceReady(),
  createCompositor:(canvas,epoch)=>{const comp=createPictureCompositor(canvas,epoch);if(activeLiveTransforms)comp.setLiveTransforms?.(activeLiveTransforms);return comp;},
  createContextLostError:(stage)=>createContextLostError(stage),
  onInvalidate:()=>{
    disposeCanvasLeaves();
  },
});
const getCompositor=()=>gpuDevice.ensureCompositor();
videoPool=(${createWebCodecsVideoPool.toString()})({
  waitForFrame,
  presentExternalFrame:(source,density)=>gpuDevice.presentExternalFrame(source,density),
});

async function presentFrame(frame,options,signal,playing){
  assertFrame(frame);
  const activeEntries=activeRenders(frame);
  checkActiveEntries(activeEntries);
  const pendingCanvas=activeEntries.filter(entry=>entry.kind==='canvas'&&!entry.ready);
  if(playing&&pendingCanvas.length>0){
    checkVisual();
    warmDecoder(frame,options);
    return {hit:'hold',provisional:true,cached:false,presented:false};
  }
  const density=gpuDevice.getEffectiveDensity(options?.density??1);
  const comp=await gpuDevice.ensureReady(signal);
  try{
    const prepared=[];
    try{
      const imgWait=decodeImages(frame,signal);
      const tasks=[];
      if(imgWait)tasks.push(imgWait);
      for(const entry of videos){
        if(entry.frames[frame]==null){entry.currentFrameSource=null;entry.preparedUrl=undefined;continue;}
        tasks.push((async()=>{
          const value=await readVideoFrame(entry,frame,playing?'sequential':'scrub',options,signal);
          if(value)prepared.push(value);
        })());
      }
      if(tasks.length>0){
        const results=await Promise.allSettled(tasks);
        signal.throwIfAborted();
        const failed=results.find(result=>result.status==='rejected');
        if(failed)throw failed.reason;
      }
      showFrame(frame);
      for(const value of prepared){
        value.entry.currentFrameSource=value.source;
        value.entry.currentFrameOrigin=value.origin;
        value.entry.activeInterpretation=value.interpretation;
        if(value.preparedUrl!==undefined)value.entry.preparedUrl=value.preparedUrl;
      }
      if(!playing&&pendingCanvas.length>0){
        await waitForFrame(Promise.all(pendingCanvas.map(entry=>entry.readyPromise)),signal);
        signal.throwIfAborted();
      }
      checkActiveEntries(activeEntries);
      for(const entry of activeEntries)renderEntry(entry,frame);
      hicFrameToken+=1;
      warmDecoder(frame,options);
      const evts=frameEvents(frame,signal);
      if(evts.length>0)await waitForFrame(Promise.all(evts),signal);
      if(activeEntries.length>0){
        const postImg=decodeImages(frame,signal);
        if(postImg)await waitForFrame(postImg,signal);
      }
      if(fontsDirty)await ensureFontsReady(signal);
      signal.throwIfAborted();
      checkVisual();
      const rendered=await comp.renderFrame(frame,signal,density,{atomicPresent:true,holdOnProvisional:playing},true);
      if(rendered?.presented!==false)gpuDevice.hideFallback2d();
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
    if(error?.code==='GPU_DEVICE_LOST')gpuDevice.markLost(error.message||'present');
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
  const sceneCss=supportsHtmlInCanvas
    ?'#hypit-scene{position:absolute;left:0;top:0;width:'+width+'px;height:'+height+'px;overflow:visible;pointer-events:none}'
    :'#hypit-scene{position:fixed;left:-99999px;top:0;width:'+width+'px;height:'+height+'px;overflow:hidden;pointer-events:none}';
  document.getElementById('hypit-program-style').textContent=
    'html,body{margin:0;width:'+width+'px;height:'+height+'px;overflow:hidden;background:transparent}*{box-sizing:border-box}#hypit-program{position:relative;width:100%;height:100%;overflow:hidden}#hypit-presentation{display:block;width:100%;height:100%}'+sceneCss;
  const styles=document.head.querySelectorAll('style[data-hypit-style]');
  for(const element of styles)if(state.document.styles[element.dataset.hypitStyle]===undefined)element.remove();
  for(const [id,css] of Object.entries(state.document.styles)){
    let element=document.getElementById('style-'+id);
    if(!element){element=document.createElement('style');element.id='style-'+id;element.dataset.hypitStyle=id;document.head.append(element);}
    if(element.textContent!==css){element.textContent=css;if(css.includes('@font-face'))fontsDirty=true;}
  }
  mountHtmlInCanvasScene();
}
installStyles();
installTransforms();
function applyProgramUpdate(update){
  if(update.baseRevision!==installedRevision||!Number.isSafeInteger(update.revision)||update.revision<=installedRevision)
    throw new Error('HTML Program update base does not match installed revision '+installedRevision+'.');
  if(captureController)throw new Error('Cannot update an executing HTML frame.');
  setLiveTransforms(null);
  clearCapturePrefetch();
  unwrapDrawableTargets();
  hicFrameToken+=1;
  hicPaintEpoch+=1;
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
      ||!same(old.pictureResources,entry.pictureResources)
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
  pruneOpaquePictureBlobUrls();
  outputFrames=state.document.outputFrames;sampleIndices=outputFrames===null?null:new Map(outputFrames.map((frame,index)=>[frame,index]));
  sourcePlans=state.sources;
  rgbTransfers=state.document.transfers;
  if(update.document.lutTables!==undefined){gpuDevice.getCurrentCompositor()?.clearTables();lutTables=structuredClone(state.document.lutTables);}
  videos=sourcePlans.map(plan=>{
    const old=oldVideos.get(plan.id);
    if(old){
      oldVideos.delete(plan.id);
      const changed=old.url!==plan.url||old.transport!==plan.transport;
      if(changed||!same(old.frames,plan.frames))old.preparedUrl=undefined;
      if(changed)old.hostStreamForcedUrl=undefined;
      return Object.assign(old,plan,{activeInterpretation:plan.interpretation});
    }
    return createVideo(plan);
  });
  videosById=new Map(videos.map(entry=>[entry.id,entry]));
  const liveVideoUrls=new Set(videos.filter(entry=>entry.transport==='container-stream').map(entry=>entry.url).filter(Boolean));
  for(const entry of oldVideos.values()){
    if(entry.url&&!liveVideoUrls.has(entry.url))videoPool.releaseUrl(entry.url);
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
let prefetchedCapture=null;
function releaseVideoBatch(batch){
  if(!batch)return;
  for(const value of batch.values){
    if(value&&value.release){
      if(value.entry.currentFrameSource===value.source)value.entry.currentFrameSource=null;
      try{value.release();}catch{}
    }
  }
}
function clearCapturePrefetch(){
  const pending=prefetchedCapture;
  prefetchedCapture=null;
  if(!pending)return;
  pending.controller.abort();
  void pending.promise.then(releaseVideoBatch,()=>{});
}
function decodeVideosBatch(frame,signal){
  if(videos.length===0)return Promise.resolve({values:[],tierCUsed:false});
  const mode=captureSequentialMode?'sequential':'scrub';
  return Promise.allSettled(videos.map(entry=>readVideoFrame(entry,frame,mode,undefined,signal))).then(results=>{
    const values=[];
    let tierCUsed=false;
    let firstError=null;
    for(const res of results){
      if(res.status==='fulfilled'){
        if(res.value){
          values.push(res.value);
          if(res.value.tierC)tierCUsed=true;
        }
      }else if(firstError===null){
        firstError=res.reason;
      }
    }
    if(firstError!==null){
      releaseVideoBatch({values});
      throw firstError;
    }
    return {values,tierCUsed};
  });
}
function startCapturePrefetch(frame,signal){
  if(videos.length===0||frame<0||frame>=state.frameCount)return;
  if(prefetchedCapture&&prefetchedCapture.frame===frame)return;
  clearCapturePrefetch();
  const controller=new AbortController();
  const onParentAbort=()=>controller.abort(signal.reason);
  if(signal.aborted){controller.abort(signal.reason);return;}
  signal.addEventListener('abort',onParentAbort,{once:true});
  const promise=decodeVideosBatch(frame,controller.signal).finally(()=>{
    signal.removeEventListener('abort',onParentAbort);
  });
  // Suppress unhandled rejection if discarded before consumption.
  promise.catch(()=>{});
  prefetchedCapture={frame,controller,promise};
}
async function prepareFrameForCapture(frame,signal){
  showFrame(frame);
  signal.throwIfAborted();
  const preImg=decodeImages(frame,signal);
  if(preImg)await waitForFrame(preImg,signal);
  if(fontsDirty)await ensureFontsReady(signal);
  signal.throwIfAborted();
  const activeEntries=activeRenders(frame);
  checkActiveEntries(activeEntries);
  const pendingCanvas=activeEntries.filter(entry=>entry.kind==='canvas'&&!entry.ready);
  if(pendingCanvas.length>0)await waitForFrame(Promise.all(pendingCanvas.map(entry=>entry.readyPromise)),signal);
  signal.throwIfAborted();
  checkActiveEntries(activeEntries);
  for(const entry of activeEntries)renderEntry(entry,frame);
  hicFrameToken+=1;
  let videoPromise;
  if(prefetchedCapture&&prefetchedCapture.frame===frame){
    const hit=prefetchedCapture;
    prefetchedCapture=null;
    videoPromise=waitForFrame(hit.promise,signal);
  }else{
    if(prefetchedCapture)clearCapturePrefetch();
    videoPromise=decodeVideosBatch(frame,signal);
  }
  const evts=frameEvents(frame,signal);
  const evtPromises=evts.map(value=>waitForFrame(value,signal));
  let batch;
  if(evtPromises.length>0){
    const [videoRes,...evtRes]=await Promise.allSettled([videoPromise,...evtPromises]);
    if(videoRes.status==='rejected')throw videoRes.reason;
    batch=videoRes.value;
    const evtFail=evtRes.find(r=>r.status==='rejected');
    if(evtFail){releaseVideoBatch(batch);throw evtFail.reason;}
  }else{
    batch=await videoPromise;
  }
  const releaseAll=()=>releaseVideoBatch(batch);
  try{
    signal.throwIfAborted();
    const byEntry=new Map(batch.values.map(v=>[v.entry,v]));
    for(const entry of videos){
      const val=byEntry.get(entry);
      if(val){
        entry.currentFrameSource=val.source;
        entry.currentFrameOrigin=val.origin;
        entry.activeInterpretation=val.interpretation;
        if(val.preparedUrl!==undefined)entry.preparedUrl=val.preparedUrl;
      }else{
        entry.currentFrameSource=null;
        entry.preparedUrl=undefined;
      }
    }
    if(activeEntries.length>0){
      const postImg=decodeImages(frame,signal);
      if(postImg)await waitForFrame(postImg,signal);
    }
    if(fontsDirty)await ensureFontsReady(signal);
    signal.throwIfAborted();
    checkVisual();
    return {release:releaseAll,tierCUsed:batch.tierCUsed};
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
      if(error?.code==='GPU_DEVICE_LOST'&&attempt===0){
        gpuDevice.markLost(error.message||'capture-render');
        continue;
      }
      throw error;
    }
  }
}
const webcodecsExporter=(${createWebCodecsExporter.toString()})({
  async renderFrameToCanvas(frame,signal,nextPrefetchFrame){
    const decodeStart=performance.now();
    const prepared=await prepareFrameForCapture(frame,signal);
    const decodeMs=performance.now()-decodeStart;
    if(nextPrefetchFrame!==undefined)startCapturePrefetch(nextPrefetchFrame,signal);
    try{
      const renderStart=performance.now();
      await renderCompositorFrameForCapture(frame,signal,1,true);
      const renderMs=performance.now()-renderStart;
      return {canvas:gpuDevice.getCurrentCompositor()?.getOutputCanvas?.()??document.getElementById('hypit-presentation'),decodeMs,renderMs,tierCUsed:prepared.tierCUsed};
    }finally{
      prepared.release();
    }
  },
  clearPrefetch(){clearCapturePrefetch();},
  getStaticSignature(frame){
    try{return getCompositor().staticSignatureAt(frame);}catch{return null;}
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
  warmFrame(frame,options){
    if(!Number.isSafeInteger(frame)||frame<0||frame>=state.frameCount)return;
    warmDecoder(Math.max(0,frame-1),options);
  },
  seekFrame(frame,options,signal){return presentFrame(frame,options,signal,false);},
  playFrame(frame,options,signal){return presentFrame(frame,options,signal,true);},
  setLiveTransforms,
  async renderLiveFrame(frame,options,signal){
    assertFrame(frame);
    const density=gpuDevice.getEffectiveDensity(options?.density??1);
    const comp=await gpuDevice.ensureReady(signal);
    comp.setLiveTransforms?.(activeLiveTransforms);
    try{
      const rendered=await comp.renderFrame(frame,signal,density,{atomicPresent:true},true);
      if(rendered?.presented!==false)gpuDevice.hideFallback2d();
      return rendered;
    }catch(error){
      if(error?.code==='GPU_DEVICE_LOST')gpuDevice.markLost(error.message||'live-present');
      throw error;
    }
  },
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
      release=(await prepareFrameForCapture(frame,signal)).release;
      await renderCompositorFrameForCapture(frame,signal,options?.density??1,undefined);
    }catch(error){
      if(error?.code==='GPU_DEVICE_LOST')gpuDevice.markLost(error.message||'applyFrame');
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
      if(error?.code==='GPU_DEVICE_LOST')gpuDevice.markLost(error.message||'exportWebCodecs');
      throw error;
    }finally{
      clearCapturePrefetch();
      captureSequentialMode=false;
      if(captureController===controller)captureController=undefined;
    }
  }
};`;
