/**
 * Standalone browser HTML leaf rasterizer module embedded in compiled picture programme documents.
 *
 * Decoupled from GPU backend implementation via thin texture upload callbacks (`deps`),
 * supporting both the zero-serialization HTML-in-Canvas fast path (`drawElementImageToTexture`
 * with explicit target dimensions and standard WebIDL dictionary feature detection)
 * and the optimized SVG `<foreignObject>` path (font/CSS caching, `MutationObserver`
 * dirty tracking, embedded `<canvas>`/`<video>` live-collection tracking, and LRU/dynamic texture reuse).
 */
export const htmlLeafRasterizerRuntime = String.raw`
function createHtmlLeafRasterizer(deps) {
  const leafTextureLru = new Map(); // key -> { tex, nodeId, width, height, bytes }
  const dynamicLeafTextures = new Map(); // nodeId -> { tex, width, height, metaKey, key, hic }
  const staticLeafKeyCache = new Map(); // nodeId -> { refKey, key }
  const leafObservers = new Map(); // nodeId -> { el, observer, dirty, liveCanvases, liveVideos }
  let leafTextureBytes = 0;
  const maxLeafTextureBytes = 64 * 1024 * 1024;
  const maxLeafTextureCount = 48;
  // WebIDL capability state for 6-arg explicit target sizing: null (unprobed) | true | false.
  let explicitHicSizeSupported = null;

  const dataUrlCache = new Map();
  const resolvedDataUrls = new Map();
  const resolvedInlineCss = new Map();
  const maxResolvedInlineCssEntries = 256;
  const scaledImgDataUrlCache = new Map();
  const imageBlobCache = new Map();
  const svgPadCache = new Map();
  const maxScaledImgCacheEntries = 64;
  const TRANSPARENT_1X1 = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  let imgScaleCanvas = null;
  let cachedFontCatalogStylesRef = null;
  let cachedFontCatalogKey = '';
  let cachedFontFaces = [];
  let cachedFontFamilies = [];
  let cachedFontHasItalic = false;
  let cachedFontExtraCss = '';
  let cachedFontExtraInlined = null;
  let cachedFontExtraInlinedValue = null;
  const xmlSerializer = new XMLSerializer();

  function touchLeafCache(key, minW = 0, minH = 0) {
    const entry = leafTextureLru.get(key);
    if (!entry) return null;
    if (entry.width < minW || entry.height < minH) return null;
    leafTextureLru.delete(key);
    leafTextureLru.set(key, entry);
    return entry;
  }

  function putLeafCache(key, nodeId, tex, width, height) {
    const existing = leafTextureLru.get(key);
    if (existing) {
      if (existing.tex !== tex) deps.deleteTexture(existing.tex);
      leafTextureBytes -= existing.bytes;
      leafTextureLru.delete(key);
    }
    const bytes = width * height * 4;
    leafTextureLru.set(key, { tex, nodeId, width, height, bytes });
    leafTextureBytes += bytes;
    while ((leafTextureBytes > maxLeafTextureBytes || leafTextureLru.size > maxLeafTextureCount) && leafTextureLru.size > 1) {
      const [oldKey, oldEntry] = leafTextureLru.entries().next().value;
      leafTextureLru.delete(oldKey);
      leafTextureBytes -= oldEntry.bytes;
      deps.deleteTexture(oldEntry.tex);
    }
  }

  function parseUnicodeRange(spec) {
    if (!spec) return null;
    const ranges = [];
    for (const raw of spec.split(',')) {
      const part = raw.trim().toUpperCase();
      if (!part.startsWith('U+')) continue;
      const body = part.slice(2);
      if (body.includes('-')) {
        const [a, b] = body.split('-');
        const start = parseInt(a, 16), end = parseInt(b, 16);
        if (Number.isFinite(start) && Number.isFinite(end)) ranges.push([start, end]);
      } else if (body.includes('?')) {
        const start = parseInt(body.replaceAll('?', '0'), 16);
        const end = parseInt(body.replaceAll('?', 'F'), 16);
        if (Number.isFinite(start) && Number.isFinite(end)) ranges.push([start, end]);
      } else {
        const cp = parseInt(body, 16);
        if (Number.isFinite(cp)) ranges.push([cp, cp]);
      }
    }
    return ranges.length > 0 ? ranges : null;
  }

  function fontCatalogMeta() {
    const state = deps.getState();
    const styles = state.document.styles;
    if (styles === cachedFontCatalogStylesRef) return cachedFontCatalogKey;
    cachedFontCatalogStylesRef = styles;
    const fontEntries = Object.entries(styles)
      .filter(([id, css]) => !state.document.nodes[id] && css.includes('@font-face'));
    const key = fontEntries.map(([id, css]) => id + ':' + css).join('\n');
    if (key !== cachedFontCatalogKey) {
      cachedFontCatalogKey = key;
      const raw = fontEntries.map(([, css]) => css).join('\n');
      const faces = [];
      let extra = '';
      let lastIndex = 0;
      const re = /@font-face\s*\{[^}]*\}/gu;
      let match;
      while ((match = re.exec(raw)) !== null) {
        if (match.index > lastIndex) extra += raw.slice(lastIndex, match.index);
        const rule = match[0];
        const famMatch = /font-family\s*:\s*(?:"([^"]+)"|'([^']+)'|([^;}\s]+))/iu.exec(rule);
        const family = (famMatch ? (famMatch[1] ?? famMatch[2] ?? famMatch[3] ?? '') : '').trim().toLowerCase();
        const styleMatch = /font-style\s*:\s*([^;}\s]+)/iu.exec(rule);
        const style = (styleMatch ? styleMatch[1] : 'normal').trim().toLowerCase();
        const rangeMatch = /unicode-range\s*:\s*([^;}]+)/iu.exec(rule);
        const ranges = parseUnicodeRange(rangeMatch ? rangeMatch[1] : '');
        faces.push({ rawRule: rule, family, style, ranges, inlined: null, inlinedValue: null });
        lastIndex = match.index + rule.length;
      }
      if (lastIndex < raw.length) extra += raw.slice(lastIndex);
      cachedFontFaces = faces;
      cachedFontFamilies = [...new Set(faces.map(f => f.family).filter(Boolean))];
      cachedFontHasItalic = faces.some(f => f.style === 'italic' || f.style === 'oblique');
      cachedFontExtraCss = extra.trim();
      cachedFontExtraInlined = null;
      cachedFontExtraInlinedValue = cachedFontExtraCss ? null : '';
    }
    return cachedFontCatalogKey;
  }

  function rangesMatchCodePoints(ranges, codePoints) {
    if (!ranges) return true;
    for (const cp of codePoints) {
      for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i];
        if (cp >= r[0] && cp <= r[1]) return true;
      }
    }
    return false;
  }

  function getInlinedFontCssForLeaf(el, rawLeafCss, signal) {
    fontCatalogMeta();
    if (cachedFontFaces.length === 0 && !cachedFontExtraCss) return '';
    const text = el.textContent || '';
    if (text.trim().length === 0) return '';
    const codePoints = new Set();
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp !== undefined && cp > 0x20) codePoints.add(cp);
    }
    if (codePoints.size === 0) return '';

    let hasItalic = false;
    let matchedFamilies = null;
    if (cachedFontFamilies.length > 1 || cachedFontHasItalic) {
      let styleBlob = (rawLeafCss || '').toLowerCase();
      if (el.hasAttribute('style')) styleBlob += ' ' + (el.getAttribute('style') || '').toLowerCase();
      for (const styled of el.querySelectorAll('[style]')) {
        styleBlob += ' ' + (styled.getAttribute('style') || '').toLowerCase();
      }
      try {
        const rootComputed = getComputedStyle(el);
        if (rootComputed?.fontFamily) styleBlob += ' ' + rootComputed.fontFamily.toLowerCase();
      } catch {}
      if (cachedFontHasItalic) {
        hasItalic = styleBlob.includes('italic') || styleBlob.includes('oblique')
          || el.querySelector('i,em') !== null;
      }
      if (cachedFontFamilies.length > 1) {
        matchedFamilies = new Set();
        for (let i = 0; i < cachedFontFamilies.length; i++) {
          const fam = cachedFontFamilies[i];
          if (styleBlob.includes(fam)) matchedFamilies.add(fam);
        }
      }
    }

    const selected = [];
    let allSync = cachedFontExtraInlinedValue !== null;
    for (let i = 0; i < cachedFontFaces.length; i++) {
      const face = cachedFontFaces[i];
      if (face.family && matchedFamilies !== null && matchedFamilies.size > 0 && !matchedFamilies.has(face.family)) continue;
      if (!hasItalic && (face.style === 'italic' || face.style === 'oblique')) continue;
      if (!rangesMatchCodePoints(face.ranges, codePoints)) continue;
      selected.push(face);
      if (face.inlinedValue === null) allSync = false;
    }
    if (selected.length === 0 && !cachedFontExtraCss) return '';
    if (allSync) {
      let out = '';
      for (let i = 0; i < selected.length; i++) {
        if (i > 0) out += '\n';
        out += selected[i].inlinedValue;
      }
      if (cachedFontExtraInlinedValue) out += (out ? '\n' : '') + cachedFontExtraInlinedValue;
      return out;
    }
    return (async () => {
      const parts = await Promise.all(selected.map(face => {
        if (face.inlinedValue !== null) return face.inlinedValue;
        if (!face.inlined) {
          face.inlined = inlineCssUrls(face.rawRule, undefined).then(val => {
            face.inlinedValue = val;
            return val;
          }).catch(err => {
            face.inlined = null;
            throw err;
          });
        }
        return deps.waitForFrame(face.inlined, signal);
      }));
      if (cachedFontExtraCss) {
        if (cachedFontExtraInlinedValue !== null) {
          parts.push(cachedFontExtraInlinedValue);
        } else {
          if (!cachedFontExtraInlined) {
            cachedFontExtraInlined = inlineCssUrls(cachedFontExtraCss, undefined).then(val => {
              cachedFontExtraInlinedValue = val;
              return val;
            }).catch(err => {
              cachedFontExtraInlined = null;
              throw err;
            });
          }
          parts.push(await deps.waitForFrame(cachedFontExtraInlined, signal));
        }
      }
      return parts.join('\n');
    })();
  }

  async function fetchAssetBlob(url, signal) {
    let promise = imageBlobCache.get(url);
    if (!promise) {
      promise = fetch(url).then(res => {
        if (!res.ok) throw new Error('Cannot inline asset ' + url);
        return res.blob();
      });
      imageBlobCache.set(url, promise);
      promise.catch(() => { if (imageBlobCache.get(url) === promise) imageBlobCache.delete(url); });
    }
    return deps.waitForFrame(promise, signal);
  }

  async function getScaledImgDataUrl(origImg, rawUrl, needW, needH, signal) {
    const natW = origImg.naturalWidth;
    const natH = origImg.naturalHeight;
    const qW = Math.min(natW, Math.max(32, Math.ceil(needW / 32) * 32));
    const qH = Math.min(natH, Math.max(32, Math.ceil(needH / 32) * 32));
    if (natW <= qW * 1.15 && natH <= qH * 1.15 && natW * natH <= 65536) return null;
    const key = rawUrl + '|' + qW + 'x' + qH;
    const cached = scaledImgDataUrlCache.get(key);
    if (cached) {
      scaledImgDataUrlCache.delete(key);
      scaledImgDataUrlCache.set(key, cached);
      return await deps.waitForFrame(cached, signal);
    }
    const pending = (async () => {
      const blob = await fetchAssetBlob(rawUrl, signal);
      const bitmap = await createImageBitmap(blob, { resizeWidth: qW, resizeHeight: qH, resizeQuality: 'high' });
      try {
        if (!imgScaleCanvas) imgScaleCanvas = document.createElement('canvas');
        if (imgScaleCanvas.width !== qW) imgScaleCanvas.width = qW;
        if (imgScaleCanvas.height !== qH) imgScaleCanvas.height = qH;
        const ctx = imgScaleCanvas.getContext('2d');
        if (!ctx) return null;
        ctx.clearRect(0, 0, qW, qH);
        ctx.drawImage(bitmap, 0, 0, qW, qH);
        return imgScaleCanvas.toDataURL('image/webp', 0.9);
      } finally {
        bitmap.close();
      }
    })();
    scaledImgDataUrlCache.set(key, pending);
    pending.catch(() => { if (scaledImgDataUrlCache.get(key) === pending) scaledImgDataUrlCache.delete(key); });
    while (scaledImgDataUrlCache.size > maxScaledImgCacheEntries) {
      const oldest = scaledImgDataUrlCache.keys().next().value;
      scaledImgDataUrlCache.delete(oldest);
    }
    return await deps.waitForFrame(pending, signal);
  }

  function isElementHiddenInLeaf(node, root) {
    for (let cur = node; cur && cur !== root; cur = cur.parentElement) {
      const st = cur.style;
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return true;
    }
    try {
      const cs = getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.001) return true;
    } catch {}
    return false;
  }

  async function toDataUrl(url, signal) {
    if (!url || url.startsWith('data:')) return url;
    const done = resolvedDataUrls.get(url);
    if (done !== undefined) return done;
    let promise = dataUrlCache.get(url);
    if (!promise) {
      promise = fetch(url).then(res => {
        if (!res.ok) throw new Error('Cannot inline asset ' + url);
        return res.blob();
      }).then(blob => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const value = String(reader.result);
          resolvedDataUrls.set(url, value);
          resolve(value);
        };
        reader.onerror = () => reject(reader.error || new Error('Cannot read asset ' + url));
        reader.readAsDataURL(blob);
      }));
      dataUrlCache.set(url, promise);
      promise.catch(() => { if (dataUrlCache.get(url) === promise) dataUrlCache.delete(url); });
    }
    return deps.waitForFrame(promise, signal);
  }

  async function inlineCssUrls(css, signal) {
    if (!css || !css.includes('url(')) return css || '';
    const cached = resolvedInlineCss.get(css);
    if (cached !== undefined) return cached;
    const matches = [...css.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/gu)];
    if (!matches.length) return css;
    const urls = [...new Set(matches.map(m => m[1] ?? m[2] ?? m[3]).filter(u => u && !u.startsWith('data:') && !u.startsWith('#')))];
    if (!urls.length) return css;
    const resolved = new Map();
    const missing = [];
    for (let i = 0; i < urls.length; i++) {
      const u = urls[i];
      const done = resolvedDataUrls.get(u);
      if (done !== undefined) resolved.set(u, done);
      else missing.push(u);
    }
    if (missing.length > 0) {
      await Promise.all(missing.map(async u => { resolved.set(u, await toDataUrl(u, signal)); }));
    }
    const out = css.replace(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/gu, (full, a, b, c) => {
      const u = a ?? b ?? c;
      const rep = resolved.get(u);
      return rep ? 'url(' + JSON.stringify(rep) + ')' : full;
    });
    resolvedInlineCss.set(css, out);
    while (resolvedInlineCss.size > maxResolvedInlineCssEntries) {
      resolvedInlineCss.delete(resolvedInlineCss.keys().next().value);
    }
    return out;
  }

  function isRealMutationRecord(rec) {
    if (rec.type === 'attributes') {
      return rec.target.getAttribute(rec.attributeName) !== rec.oldValue;
    }
    if (rec.type === 'characterData') {
      return rec.target.data !== rec.oldValue;
    }
    if (rec.type === 'childList') {
      if (rec.removedNodes.length === 1 && rec.addedNodes.length === 1) {
        const rem = rec.removedNodes[0];
        const add = rec.addedNodes[0];
        if (rem.nodeType === 3 && add.nodeType === 3 && rem.data === add.data) return false;
      }
      return true;
    }
    return true;
  }

  function ensureLeafObserver(nodeId, el) {
    let entry = leafObservers.get(nodeId);
    if (entry && entry.el === el) {
      const records = entry.observer.takeRecords();
      // Embedded <canvas>/<video> mutate pixels without emitting DOM MutationRecords.
      if (!entry.dirty && (entry.liveCanvases.length > 0 || entry.liveVideos.length > 0)) {
        entry.dirty = true;
      } else if (!entry.dirty && records.length > 0) {
        for (let i = 0; i < records.length; i++) {
          if (isRealMutationRecord(records[i])) { entry.dirty = true; break; }
        }
      }
      return entry;
    }
    if (entry) {
      try { entry.observer.disconnect(); } catch {}
    }
    const created = {
      el,
      observer: null,
      dirty: true,
      liveCanvases: el.getElementsByTagName('canvas'),
      liveVideos: el.getElementsByTagName('video'),
    };
    const observer = new MutationObserver(records => {
      if (created.dirty) return;
      for (let i = 0; i < records.length; i++) {
        if (isRealMutationRecord(records[i])) { created.dirty = true; break; }
      }
    });
    observer.observe(el, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeOldValue: true,
      characterData: true,
      characterDataOldValue: true,
    });
    created.observer = observer;
    leafObservers.set(nodeId, created);
    return created;
  }

  function resetLeafObserverDirty(entry) {
    if (!entry) return;
    entry.observer.takeRecords();
    entry.dirty = false;
  }

  function disconnectLeafObserver(nodeId) {
    const entry = leafObservers.get(nodeId);
    if (!entry) return;
    try { entry.observer.disconnect(); } catch {}
    leafObservers.delete(nodeId);
  }

  function clearLeafObservers() {
    for (const entry of leafObservers.values()) {
      try { entry.observer.disconnect(); } catch {}
    }
    leafObservers.clear();
  }

  function preparePlan(nodeId, node, density) {
    const el = document.getElementById(nodeId);
    if (!el) return null;
    const state = deps.getState();
    const maxTexSize = deps.getMaxTexSize();
    const leafObs = node.hasSetup ? ensureLeafObserver(nodeId, el) : null;
    const hasEmbeddedCanvas = leafObs
      ? leafObs.liveCanvases.length > 0
      : el.getElementsByTagName('canvas').length > 0;
    const hasEmbeddedMedia = hasEmbeddedCanvas
      || (leafObs ? leafObs.liveVideos.length > 0 : el.getElementsByTagName('video').length > 0);

    const refW = node.reference.width, refH = node.reference.height;
    let padL = Math.max(0, Math.ceil(node.outset?.left ?? 0));
    let padR = Math.max(0, Math.ceil(node.outset?.right ?? 0));
    let padT = Math.max(0, Math.ceil(node.outset?.top ?? 0));
    let padB = Math.max(0, Math.ceil(node.outset?.bottom ?? 0));
    const canReuseSvgPad = !node.hasSetup || (!leafObs.dirty && state.document.styles === cachedFontCatalogStylesRef);
    const cachedSvgPad = canReuseSvgPad ? svgPadCache.get(nodeId) : undefined;
    if (cachedSvgPad !== undefined) {
      if (cachedSvgPad !== null) {
        padL = Math.max(padL, cachedSvgPad[0]);
        padT = Math.max(padT, cachedSvgPad[1]);
        padR = Math.max(padR, cachedSvgPad[2]);
        padB = Math.max(padB, cachedSvgPad[3]);
      }
    } else if (el.querySelector('svg') !== null) {
      let svgL = 0, svgT = 0, svgR = 0, svgB = 0;
      try {
        for (const svgEl of el.querySelectorAll('svg')) {
          const b = svgEl.getBBox();
          if (b.width > 0 && b.height > 0) {
            if (b.x < 0) svgL = Math.max(svgL, Math.ceil(-b.x));
            if (b.y < 0) svgT = Math.max(svgT, Math.ceil(-b.y));
            if (b.x + b.width > refW) svgR = Math.max(svgR, Math.ceil(b.x + b.width - refW));
            if (b.y + b.height > refH) svgB = Math.max(svgB, Math.ceil(b.y + b.height - refH));
          }
        }
      } catch {}
      padL = Math.max(padL, svgL);
      padT = Math.max(padT, svgT);
      padR = Math.max(padR, svgR);
      padB = Math.max(padB, svgB);
      svgPadCache.set(nodeId, [svgL, svgT, svgR, svgB]);
    } else {
      svgPadCache.set(nodeId, null);
    }

    const totalW = refW + padL + padR;
    const totalH = refH + padT + padB;
    const region = (padL || padR || padT || padB)
      ? { x: node.reference.x - padL, y: node.reference.y - padT, width: totalW, height: totalH }
      : node.reference;
    let pw = Math.max(1, Math.round(totalW * density));
    let ph = Math.max(1, Math.round(totalH * density));
    if (pw > maxTexSize || ph > maxTexSize) {
      const k = Math.min(maxTexSize / pw, maxTexSize / ph);
      pw = Math.max(1, Math.floor(pw * k));
      ph = Math.max(1, Math.floor(ph * k));
    }

    const fontKey = fontCatalogMeta();
    const rawLeafCss = state.document.styles[nodeId] || '';
    const padKey = padL + ',' + padT + ',' + padR + ',' + padB;
    const metaKey = nodeId + '|' + refW + 'x' + refH + '|' + padKey + '|' + fontKey + '|' + rawLeafCss;
    let staticCacheKey = null;

    if (!node.hasSetup) {
      const refKey = refW + 'x' + refH + '|' + padKey + '|' + fontKey;
      const cachedKey = staticLeafKeyCache.get(nodeId);
      if (cachedKey && cachedKey.refKey === refKey) staticCacheKey = cachedKey.key;
      else {
        staticCacheKey = metaKey + '|' + (state.document.nodes[nodeId]?.html || '');
        staticLeafKeyCache.set(nodeId, { refKey, key: staticCacheKey });
      }
      if (!hasEmbeddedMedia) {
        const hit = touchLeafCache(staticCacheKey, pw, ph);
        if (hit) {
          return { hit: { fbo: null, tex: hit.tex, width: hit.width, height: hit.height, region, pooled: false } };
        }
      }
    } else {
      const dyn = dynamicLeafTextures.get(nodeId);
      if (!hasEmbeddedMedia && !leafObs.dirty && dyn && dyn.metaKey === metaKey && dyn.width >= pw && dyn.height >= ph) {
        return { hit: { fbo: null, tex: dyn.tex, width: dyn.width, height: dyn.height, region, pooled: false } };
      }
    }

    return {
      hit: null,
      nodeId,
      node,
      density,
      el,
      leafObs,
      hasEmbeddedCanvas,
      hasEmbeddedMedia,
      refW,
      refH,
      padL,
      padT,
      padR,
      padB,
      totalW,
      totalH,
      region,
      pw,
      ph,
      rawLeafCss,
      metaKey,
      staticCacheKey,
      ensured: null,
    };
  }

  function prepareDrawableTarget(plan) {
    if (!plan || plan.hit || !deps.canUseHtmlInCanvas) return false;
    if (plan.ensured) return plan.ensured.layoutChanged;
    const ensured = deps.ensureDrawableTarget(
      plan.nodeId, plan.el, plan.refW, plan.refH, plan.padL, plan.padT, plan.padR, plan.padB,
    );
    // Drain wrapper/attribute mutations caused by ensureDrawableTarget without clearing component dirtiness.
    if (plan.leafObs) plan.leafObs.observer.takeRecords();
    plan.ensured = ensured;
    return ensured.layoutChanged;
  }

  async function rasterizePrepared(plan, signal, frameToken) {
    if (!plan) return null;
    if (plan.hit) return plan.hit;
    const {
      nodeId, node, el, leafObs, hasEmbeddedCanvas, hasEmbeddedMedia,
      refW, refH, padL, padT, padR, padB, totalW, totalH, region, pw, ph,
      rawLeafCss, metaKey, staticCacheKey,
    } = plan;
    const maxTexSize = deps.getMaxTexSize();

    if (deps.canUseHtmlInCanvas) {
      try {
        const canvas = deps.getCanvas();
        const preEnsured = plan.ensured !== null;
        if (!preEnsured) prepareDrawableTarget(plan);
        const targetEl = plan.ensured.target;
        await deps.waitDrawablePaint(frameToken, preEnsured ? false : plan.ensured.layoutChanged, signal);
        signal?.throwIfAborted();
        deps.assertAlive('hic-upload');

        // Determine target pixel dimensions:
        // - If browser reads explicit { width, height } (or has not been probed yet), rasterize exact pw x ph.
        // - If browser ignores the 6th config argument (legacy 5-arg draft), require exact integer coverage defW >= pw && defH >= ph.
        let uploadW = pw;
        let uploadH = ph;
        let useExplicitSize = explicitHicSizeSupported !== false;
        let hicEligible = true;
        if (!useExplicitSize) {
          const defSize = canvas.getElementImageDefaultSize(targetEl);
          const defW = Math.min(maxTexSize, Math.max(1, Math.round(defSize.width)));
          const defH = Math.min(maxTexSize, Math.max(1, Math.round(defSize.height)));
          if (defW >= pw && defH >= ph) {
            uploadW = defW;
            uploadH = defH;
          } else {
            hicEligible = false;
          }
        }

        if (hicEligible) {
          const isDynamic = node.hasSetup || hasEmbeddedMedia;
          let tex;
          let needsAlloc = true;
          if (isDynamic) {
            let dyn = dynamicLeafTextures.get(nodeId);
            if (!dyn) {
              tex = deps.createTexture();
              if (!tex) throw deps.createContextLostError('hic-tex');
              dyn = { tex, width: uploadW, height: uploadH, metaKey, key: null, hic: true };
              dynamicLeafTextures.set(nodeId, dyn);
            } else {
              tex = dyn.tex;
              needsAlloc = dyn.width !== uploadW || dyn.height !== uploadH;
              dyn.width = uploadW;
              dyn.height = uploadH;
              dyn.metaKey = metaKey;
              dyn.key = null;
              dyn.hic = true;
            }
          } else {
            tex = deps.createTexture();
            if (!tex) throw deps.createContextLostError('hic-tex');
          }

          let probedExplicit = explicitHicSizeSupported;
          if (useExplicitSize && explicitHicSizeSupported === null) {
            probedExplicit = deps.uploadHtmlElement(tex, targetEl, uploadW, uploadH, needsAlloc, true, true);
            explicitHicSizeSupported = probedExplicit;
          } else {
            deps.uploadHtmlElement(tex, targetEl, uploadW, uploadH, needsAlloc, useExplicitSize, false);
          }

          // If the very first probe revealed a legacy 5-arg browser that ignored { width, height },
          // verify whether the actual default-sized rasterization matches uploadW x uploadH; if not,
          // discard the mismatched texture and fall through cleanly to SVG foreignObject.
          let sizeValid = true;
          if (useExplicitSize && probedExplicit === false) {
            const defSize = canvas.getElementImageDefaultSize(targetEl);
            const defW = Math.min(maxTexSize, Math.max(1, Math.round(defSize.width)));
            const defH = Math.min(maxTexSize, Math.max(1, Math.round(defSize.height)));
            if (defW !== uploadW || defH !== uploadH) {
              sizeValid = false;
              if (isDynamic) {
                const dyn = dynamicLeafTextures.get(nodeId);
                if (dyn) { deps.deleteTexture(dyn.tex); dynamicLeafTextures.delete(nodeId); }
              } else {
                deps.deleteTexture(tex);
              }
            }
          }

          if (sizeValid) {
            deps.onRasterized();
            if (!isDynamic) {
              putLeafCache(staticCacheKey, nodeId, tex, uploadW, uploadH);
            } else {
              resetLeafObserverDirty(leafObs);
            }
            return { fbo: null, tex, width: uploadW, height: uploadH, region, pooled: false };
          }
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        // Fall through to SVG foreignObject when HTML-in-Canvas cannot rasterize an exotic element.
      }
    }

    const fontCssOrPromise = getInlinedFontCssForLeaf(el, rawLeafCss, signal);
    const fontCss = typeof fontCssOrPromise === 'string' ? fontCssOrPromise : await fontCssOrPromise;

    const clone = el.cloneNode(true);
    clone.removeAttribute('drawable');
    clone.style.display = '';
    clone.style.visibility = 'visible';
    clone.style.position = 'relative';
    clone.style.left = '0';
    clone.style.top = '0';
    clone.style.width = refW + 'px';
    clone.style.height = refH + 'px';

    // Preserve pixels from nested <canvas> elements for non-HIC / fallback foreignObject rasterization.
    if (hasEmbeddedCanvas) {
      const origCanvases = el.getElementsByTagName('canvas');
      const cloneCanvases = [...clone.getElementsByTagName('canvas')];
      for (let i = 0; i < origCanvases.length && i < cloneCanvases.length; i++) {
        const c = origCanvases[i];
        if (c.width > 0 && c.height > 0) {
          const img = document.createElement('img');
          img.src = c.toDataURL('image/png');
          img.className = c.className;
          img.style.cssText = c.style.cssText;
          cloneCanvases[i].replaceWith(img);
        }
      }
    }

    // Inline external <img> src (skip hidden images; downscale oversized images to display-bucket WebP) and style url(...).
    const origImgs = el.querySelectorAll('img[src]');
    if (origImgs.length > 0) {
      const cloneImgs = clone.querySelectorAll('img[src]');
      const scaleX = pw / Math.max(1, totalW);
      const scaleY = ph / Math.max(1, totalH);
      const imgTasks = [];
      for (let idx = 0; idx < cloneImgs.length; idx++) {
        const img = cloneImgs[idx];
        const raw = img.getAttribute('src');
        if (!raw || raw.startsWith('data:')) continue;
        const orig = origImgs[idx];
        imgTasks.push((async () => {
          if (orig) {
            if (isElementHiddenInLeaf(orig, el)) {
              img.setAttribute('src', TRANSPARENT_1X1);
              return;
            }
            if (orig.complete && orig.naturalWidth > 0) {
              const rect = orig.getBoundingClientRect();
              if (rect.width < 0.5 || rect.height < 0.5) {
                img.setAttribute('src', TRANSPARENT_1X1);
                return;
              }
              const needW = Math.min(orig.naturalWidth, pw, Math.max(16, Math.ceil(rect.width * scaleX * 1.5)));
              const needH = Math.min(orig.naturalHeight, ph, Math.max(16, Math.ceil(rect.height * scaleY * 1.5)));
              const scaled = await getScaledImgDataUrl(orig, raw, needW, needH, signal);
              if (scaled) {
                img.setAttribute('src', scaled);
                return;
              }
            }
          }
          const done = resolvedDataUrls.get(raw);
          img.setAttribute('src', done !== undefined ? done : await toDataUrl(raw, signal));
        })());
      }
      if (imgTasks.length > 0) await Promise.all(imgTasks);
    }

    const urlStyledEls = [];
    const rootStyle = clone.getAttribute('style');
    if (rootStyle && rootStyle.includes('url(')) urlStyledEls.push([clone, rootStyle]);
    const styledChildren = clone.querySelectorAll('[style]');
    for (let i = 0; i < styledChildren.length; i++) {
      const item = styledChildren[i];
      const st = item.getAttribute('style');
      if (st && st.includes('url(')) urlStyledEls.push([item, st]);
    }
    if (urlStyledEls.length > 0) {
      await Promise.all(urlStyledEls.map(async ([item, st]) => {
        item.setAttribute('style', await inlineCssUrls(st, signal));
      }));
    }

    const leafCss = !rawLeafCss || !rawLeafCss.includes('url(')
      ? rawLeafCss
      : (resolvedInlineCss.get(rawLeafCss) ?? await inlineCssUrls(rawLeafCss, signal));
    const xhtml = xmlSerializer.serializeToString(clone);
    const dynamicContentKey = node.hasSetup ? (metaKey + '|' + xhtml) : null;
    if (node.hasSetup) {
      const dyn = dynamicLeafTextures.get(nodeId);
      if (dyn && !dyn.hic && dyn.key === dynamicContentKey && dyn.width >= pw && dyn.height >= ph) {
        dyn.metaKey = metaKey;
        resetLeafObserverDirty(leafObs);
        return { fbo: null, tex: dyn.tex, width: dyn.width, height: dyn.height, region, pooled: false };
      }
    }

    const safeCss = ('*{box-sizing:border-box}html,body{margin:0;padding:0;background:transparent}' + fontCss + '\n' + leafCss).replaceAll(']]>', ']]]]><![CDATA[>');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + pw + '" height="' + ph + '" viewBox="0 0 ' + totalW + ' ' + totalH + '">'
      + '<foreignObject x="0" y="0" width="' + totalW + '" height="' + totalH + '">'
      + '<div xmlns="http://www.w3.org/1999/xhtml" style="width:' + totalW + 'px;height:' + totalH + 'px;padding:' + padT + 'px ' + padR + 'px ' + padB + 'px ' + padL + 'px;margin:0;position:relative;overflow:visible">'
      + '<style><![CDATA[' + safeCss + ']]></style>'
      + xhtml
      + '</div></foreignObject></svg>';
    const svgDataUrl = 'data:image/svg+xml;charset=utf-8,' + svg.replace(/[%#\r\n]/g, ch =>
      ch === '%' ? '%25' : ch === '#' ? '%23' : ch === '\r' ? '%0D' : '%0A'
    );
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = svgDataUrl;
    await deps.waitForFrame(img.decode(), signal);
    signal?.throwIfAborted();
    deps.assertAlive('rasterize-upload');
    deps.onRasterized();
    if (node.hasSetup || hasEmbeddedMedia) {
      let dyn = dynamicLeafTextures.get(nodeId);
      if (!dyn) {
        const tex = deps.createTexture();
        if (!tex) throw deps.createContextLostError('rasterize-tex');
        deps.uploadDomImage(tex, img, false);
        dyn = { tex, width: pw, height: ph, metaKey, key: dynamicContentKey, hic: false };
        dynamicLeafTextures.set(nodeId, dyn);
      } else {
        const sameSize = dyn.width === pw && dyn.height === ph;
        deps.uploadDomImage(dyn.tex, img, sameSize);
        dyn.width = pw;
        dyn.height = ph;
        dyn.metaKey = metaKey;
        dyn.key = dynamicContentKey;
        dyn.hic = false;
      }
      resetLeafObserverDirty(leafObs);
      return { fbo: null, tex: dyn.tex, width: pw, height: ph, region, pooled: false };
    }
    const tex = deps.createTexture();
    if (!tex) throw deps.createContextLostError('rasterize-tex');
    deps.uploadDomImage(tex, img, false);
    putLeafCache(staticCacheKey, nodeId, tex, pw, ph);
    return { fbo: null, tex, width: pw, height: ph, region, pooled: false };
  }

  async function rasterize(nodeId, node, density, signal, frameToken) {
    const plan = preparePlan(nodeId, node, density);
    if (!plan) return null;
    if (plan.hit) return plan.hit;
    return await rasterizePrepared(plan, signal, frameToken);
  }

  function invalidateNode(nodeId) {
    for (const [key, entry] of [...leafTextureLru]) {
      if (entry.nodeId === nodeId) {
        deps.deleteTexture(entry.tex);
        leafTextureBytes -= entry.bytes;
        leafTextureLru.delete(key);
      }
    }
    const dyn = dynamicLeafTextures.get(nodeId);
    if (dyn) {
      deps.deleteTexture(dyn.tex);
      dynamicLeafTextures.delete(nodeId);
    }
    staticLeafKeyCache.delete(nodeId);
    svgPadCache.delete(nodeId);
    disconnectLeafObserver(nodeId);
  }

  function invalidateAll() {
    for (const entry of leafTextureLru.values()) deps.deleteTexture(entry.tex);
    leafTextureLru.clear();
    leafTextureBytes = 0;
    for (const entry of dynamicLeafTextures.values()) deps.deleteTexture(entry.tex);
    dynamicLeafTextures.clear();
    staticLeafKeyCache.clear();
    svgPadCache.clear();
    clearLeafObservers();
    cachedFontCatalogStylesRef = null;
  }

  function prune(liveNodeIds) {
    for (const [key, entry] of [...leafTextureLru]) {
      if (!liveNodeIds.has(entry.nodeId)) {
        deps.deleteTexture(entry.tex);
        leafTextureBytes -= entry.bytes;
        leafTextureLru.delete(key);
      }
    }
    for (const [id, entry] of dynamicLeafTextures) {
      if (!liveNodeIds.has(id)) {
        deps.deleteTexture(entry.tex);
        dynamicLeafTextures.delete(id);
      }
    }
    for (const id of staticLeafKeyCache.keys()) if (!liveNodeIds.has(id)) staticLeafKeyCache.delete(id);
    for (const id of svgPadCache.keys()) if (!liveNodeIds.has(id)) svgPadCache.delete(id);
    for (const id of [...leafObservers.keys()]) if (!liveNodeIds.has(id)) disconnectLeafObserver(id);
  }

  function dispose(canDeleteTextures) {
    if (canDeleteTextures) {
      for (const entry of leafTextureLru.values()) deps.deleteTexture(entry.tex);
      for (const entry of dynamicLeafTextures.values()) deps.deleteTexture(entry.tex);
    }
    leafTextureLru.clear();
    leafTextureBytes = 0;
    dynamicLeafTextures.clear();
    staticLeafKeyCache.clear();
    svgPadCache.clear();
    clearLeafObservers();
    cachedFontCatalogStylesRef = null;
    resolvedInlineCss.clear();
  }

  return {
    preparePlan,
    prepareDrawableTarget,
    rasterizePrepared,
    rasterize,
    fontCatalogMeta,
    getInlinedFontCssForLeaf,
    inlineCssUrls,
    serializeXml: node => xmlSerializer.serializeToString(node),
    invalidateNode,
    invalidateAll,
    prune,
    dispose,
  };
}
`;
