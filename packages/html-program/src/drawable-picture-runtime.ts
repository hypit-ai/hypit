/** Capture composed HTML Picture inputs after their descendants have painted. */
export const drawablePictureRuntime = String.raw`
let drawableCanvases,drawableInputs,drawableSnapshots,drawableVisuals=[];
function refreshDrawableIndex(){
  const previous=new Map(drawableVisuals.map(visual=>[visual.root,visual]));
  drawableCanvases=[...document.querySelectorAll('canvas[data-hypit-drawable]')];
  drawableInputs=new Map(drawableCanvases.map(canvas=>[canvas,[]]));
  drawableSnapshots=new Map();
  for(const canvas of drawableCanvases){
    const parent=canvas.parentElement.closest('canvas[data-hypit-drawable]');
    if(parent)drawableInputs.get(parent).push(canvas);
    if(canvas.dataset.hypitSnapshot){const snapshot=document.getElementById(canvas.dataset.hypitSnapshot);drawableSnapshots.set(canvas,snapshot);drawableInputs.get(canvas).push(snapshot);}
  }
  drawableVisuals=drawableVisualAssets.map(({id,urls})=>{
    const root=document.getElementById(id),old=previous.get(root);
    return old&&JSON.stringify(old.urls)===JSON.stringify(urls)?old:{root,urls};
  });
}
refreshDrawableIndex();
const drawableImageURLs = new Map();
const drawableImageLoads = new Map();
let drawableMixLayer;

function loadDrawableImage(url) {
  const pending = drawableImageLoads.get(url);
  if (pending) return pending;
  const load = fetch(url, { mode: 'cors' }).then(async response => {
    if (!response.ok) throw new Error('Cannot read drawable Picture image ' + url + '.');
    const drawable = URL.createObjectURL(await response.blob());
    drawableImageURLs.set(url, drawable);
    return drawable;
  }).catch(error => {
    drawableImageLoads.delete(url);
    throw error;
  });
  drawableImageLoads.set(url, load);
  return load;
}

async function bindDrawableVisual(visual) {
  await Promise.all(visual.urls.map(loadDrawableImage));
  const alternatives = visual.urls.map(url => url.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&'));
  const references = new RegExp('(?:' + alternatives.join('|') + ')(?![\\w%:/?#.-])', 'g');
  const bind = value => value.replace(references, url => drawableImageURLs.get(url));
  for (const element of visual.root.querySelectorAll('*')) {
    for (const attribute of element.attributes) {
      const value = bind(attribute.value);
      if (value !== attribute.value) attribute.value = value;
    }
    if (element.localName === 'style') element.textContent = bind(element.textContent);
  }
}

/** A sandboxed Programme binds its declared project image bytes to its own drawable origin. */
async function prepareDrawableVisuals(active) {
  await Promise.all(drawableVisuals.filter(visual => active(visual.root)).map(visual => {
    visual.ready ??= bindDrawableVisual(visual).catch(error => {
      delete visual.ready;
      throw error;
    });
    return visual.ready;
  }));
}

function paintAlphaMix(canvas, context, frame) {
  const [base, effect, matte] = canvas.children;
  const snapshot = base.querySelector('canvas[data-hypit-drawable="snapshot"]');
  const {width, height} = canvas;
  const effectRoot = effect.querySelector(':scope > [data-hypit-raster-origin] > [data-hypit-spans]');
  if (!inFrame(spans(effectRoot), frame)) {
    context.drawImage(snapshot, 0, 0, width, height);
    return;
  }

  context.drawElementImage(effect, 0, 0, width, height, { preserveElementGeometry: true });
  context.globalCompositeOperation = 'destination-in';
  context.drawElementImage(matte, 0, 0, width, height, { preserveElementGeometry: true });
  drawableMixLayer ??= new OffscreenCanvas(width, height);
  if (drawableMixLayer.width !== width) drawableMixLayer.width = width;
  if (drawableMixLayer.height !== height) drawableMixLayer.height = height;
  const layer = drawableMixLayer.getContext('2d');
  layer.globalCompositeOperation = 'copy';
  layer.drawImage(canvas, 0, 0);

  context.globalCompositeOperation = 'copy';
  context.drawImage(snapshot, 0, 0, width, height);
  context.globalCompositeOperation = 'destination-out';
  context.drawElementImage(matte, 0, 0, width, height, { preserveElementGeometry: true });
  // The two premultiplied signals already carry complementary weights.
  context.globalCompositeOperation = 'lighter';
  context.drawImage(drawableMixLayer, 0, 0);
}

function paintDrawablePicture(canvas, frame, signal) {
  const context = canvas.getContext('2d');
  signal?.throwIfAborted();
  const snapshot = drawableSnapshots.get(canvas);
  if (snapshot) {
    context.clearRect(0,0,canvas.width,canvas.height);
    context.globalCompositeOperation = 'copy';
    const source=snapshot.hypitRasterRegion,target=canvas.hypitRasterRegion;
    if(source&&target)context.drawImage(snapshot,(source.x-target.x)*canvas.width/target.width,(source.y-target.y)*canvas.height/target.height,source.width*canvas.width/target.width,source.height*canvas.height/target.height);
    else context.drawImage(snapshot, 0, 0, canvas.width, canvas.height);
    return;
  }
  if (typeof canvas.requestPaint !== 'function' || typeof context?.drawElementImage !== 'function') {
    throw new Error('Picture compositing requires a browser with HTML-in-Canvas.');
  }
  const [content, matte] = canvas.children;
  const {width, height} = canvas;
  return new Promise((resolve, reject) => {
    const abort = () => {
      canvas.removeEventListener('paint', paint);
      reject(signal.reason);
    };
    const paint = () => {
      signal?.removeEventListener('abort', abort);
      try {
        context.clearRect(0, 0, width, height);
        const kind = canvas.dataset.hypitDrawable;
        if (kind === 'alpha-mix') paintAlphaMix(canvas, context, frame);
        else {
          context.drawElementImage(content, 0, 0, width, height, { preserveElementGeometry: true });
          if (kind === 'alpha-mask') {
            context.globalCompositeOperation = 'destination-in';
            context.drawElementImage(matte, 0, 0, width, height, { preserveElementGeometry: true });
          } else if (kind === 'rgb-transfer') applyPictureRgbTransfer(canvas, context, frame);
        }
        resolve();
      } catch (error) {
        reject(error);
      } finally {
        context.globalCompositeOperation = 'source-over';
      }
    };
    canvas.addEventListener('paint', paint, { once: true });
    signal?.addEventListener('abort', abort, { once: true });
    canvas.requestPaint();
  });
}

async function paintDrawablePictures(frame, signal) {
  const active = drawableCanvases.filter((_, index) => drawableCoverage[index].every(coverage => inFrame(coverage, frame)));
  preparePictureGeometry(frame,active);
  const selected = new Set(active);
  const tasks = new Map();
  const paint = canvas => {
    if (!selected.has(canvas)) return;
    const pending = tasks.get(canvas);
    if (pending) return pending;
    const ready = Promise.all(drawableInputs.get(canvas).map(paint))
      .then(() => paintDrawablePicture(canvas, frame, signal));
    tasks.set(canvas, ready);
    return ready;
  };
  await Promise.all(active.map(paint));
}
`;
