/** Capture composed HTML Picture inputs after their descendants have painted. */
export const drawablePictureRuntime = String.raw`
const drawableCanvases = [...document.querySelectorAll('canvas[data-hypit-drawable]')];
const drawableInputs = new Map(drawableCanvases.map(canvas => [canvas, []]));
const drawableSnapshots = new Map();
for (const canvas of drawableCanvases) {
  const parent = canvas.parentElement.closest('canvas[data-hypit-drawable]');
  if (parent) drawableInputs.get(parent).push(canvas);
  if (canvas.dataset.hypitSnapshot) {
    const snapshot = document.getElementById(canvas.dataset.hypitSnapshot);
    drawableSnapshots.set(canvas, snapshot);
    drawableInputs.get(canvas).push(snapshot);
  }
}
const drawableVisuals = drawableVisualAssets.map(({id, urls}) => ({ root: document.getElementById(id), urls }));
const drawableImageURLs = new Map();
const drawableImageLoads = new Map();
let drawablePaintBackup;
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
  const snapshot = base.firstElementChild;
  const {width, height} = canvas;
  if (!inFrame(spans(effect.firstElementChild), frame)) {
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

function paintDrawablePicture(canvas, frame, signal, preservePrevious) {
  const context = canvas.getContext('2d');
  signal?.throwIfAborted();
  const snapshot = drawableSnapshots.get(canvas);
  if (snapshot) {
    context.globalCompositeOperation = 'copy';
    context.drawImage(snapshot, 0, 0, canvas.width, canvas.height);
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
      let previous;
      try {
        if (preservePrevious) {
          // A visible preview can keep its backing pixels if a live draft cannot be drawn.
          drawablePaintBackup ??= new OffscreenCanvas(width, height);
          if (drawablePaintBackup.width !== width) drawablePaintBackup.width = width;
          if (drawablePaintBackup.height !== height) drawablePaintBackup.height = height;
          const backup = drawablePaintBackup.getContext('2d');
          backup.globalCompositeOperation = 'copy';
          backup.drawImage(canvas, 0, 0);
          previous = drawablePaintBackup;
        }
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
        if (previous) {
          context.globalCompositeOperation = 'copy';
          context.drawImage(previous, 0, 0);
        }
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

async function paintDrawablePictures(frame, signal, preservePrevious = false) {
  const active = drawableCanvases.filter((_, index) => drawableCoverage[index].every(coverage => inFrame(coverage, frame)));
  const selected = new Set(active);
  const tasks = new Map();
  const paint = canvas => {
    if (!selected.has(canvas)) return;
    const pending = tasks.get(canvas);
    if (pending) return pending;
    const ready = Promise.all(drawableInputs.get(canvas).map(paint))
      .then(() => paintDrawablePicture(canvas, frame, signal, preservePrevious));
    tasks.set(canvas, ready);
    return ready;
  };
  await Promise.all(active.map(paint));
}
`;
