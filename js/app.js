/* Patch Maker app UI */
(function () {
  'use strict';
  const $ = s => document.querySelector(s);
  const $$ = s => [...document.querySelectorAll(s)];
  const nextFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 16)));
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const DEFAULTS = {
    k: 6, detail: 3, widthIn: 2, lineMm: 1.2, style: 'light',
    allowance: 0.125, mirror: false, pieces: 0, merges: [], colors: {}, erased: []
  };
  const WORK_MAX = 640;

  // ---------- storage (IndexedDB) ----------
  const DB = {
    db: null,
    open() {
      return new Promise((res, rej) => {
        const r = indexedDB.open('patchmaker', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('patches', { keyPath: 'id' });
        r.onsuccess = () => { this.db = r.result; res(); };
        r.onerror = () => rej(r.error);
      });
    },
    store(mode) { return this.db.transaction('patches', mode).objectStore('patches'); },
    req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); },
    // When storage is unavailable (e.g. private browsing) the app still works, it just can't keep patches.
    all() { return this.db ? this.req(this.store('readonly').getAll()) : Promise.resolve([]); },
    get(id) { return this.db ? this.req(this.store('readonly').get(id)) : Promise.resolve(null); },
    put(p) { return this.db ? this.req(this.store('readwrite').put(p)) : Promise.resolve(); },
    del(id) { return this.db ? this.req(this.store('readwrite').delete(id)) : Promise.resolve(); }
  };
  // Legacy records stored photo blobs as {buf, type}; only read now, to migrate them away
  const unpack = o => o ? new Blob([o.buf], { type: o.type }) : null;

  // ---------- state ----------
  const S = {
    patch: null,      // {id,name,created,updated,src,orig,thumb,settings}
    work: null,       // ImageData at working size
    A: null, Akey: '',
    B: null,
    mode: 'pick',
    selected: -1,
    tab: 'shape'
  };
  const set = () => S.patch.settings;

  // ---------- screens ----------
  function show(id) {
    $$('.screen').forEach(s => s.classList.toggle('active', s.id === id));
    window.scrollTo(0, 0);
  }
  function busy(on, text) {
    $('#busy').classList.toggle('on', !!on);
    if (text) $('#busyText').textContent = text;
  }
  let toastT;
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('on');
    clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 2600);
  }

  // ---------- HOME ----------
  async function renderHome() {
    const list = (await DB.all()).sort((a, b) => b.updated - a.updated);
    $('#emptyMsg').hidden = list.length > 0;
    $('#savedGrid').innerHTML = list.map(p => `
      <div class="card" data-id="${p.id}">
        <div class="thumb">${p.thumb ? `<img src="${p.thumb}" alt="">` : ''}</div>
        <div class="meta"><b>${esc(p.name)}</b><span>${new Date(p.updated).toLocaleDateString()}</span></div>
        <button class="del" data-del="${p.id}" aria-label="Delete">✕</button>
      </div>`).join('');
  }
  $('#savedGrid').addEventListener('click', async e => {
    const del = e.target.closest('[data-del]');
    if (del) {
      e.stopPropagation();
      if (confirm('Delete this patch?')) { await DB.del(del.dataset.del); renderHome(); }
      return;
    }
    const card = e.target.closest('.card');
    if (card) {
      const p = await DB.get(card.dataset.id);
      if (p) openPatch(p); else { toast('That patch is no longer saved'); renderHome(); }
    }
  });

  $('#fileInput').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    startCrop(f, null);
  });

  // ---------- CROP ----------
  const C = { img: null, rect: null, scale: 1, ox: 0, oy: 0, file: null, existing: null };
  function loadImage(blob) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(blob), img = new Image();
      img.onload = () => { res(img); setTimeout(() => URL.revokeObjectURL(url), 1000); };
      img.onerror = () => rej(new Error('Could not open that image'));
      img.src = url;
    });
  }
  async function startCrop(blob, existing) {
    try { C.img = await loadImage(blob); } catch (err) { alert(err.message); return; }
    C.file = blob; C.existing = existing;
    const { naturalWidth: w, naturalHeight: h } = C.img;
    C.rect = { x: w * 0.05, y: h * 0.05, w: w * 0.9, h: h * 0.9 };
    show('crop');
    await nextFrame();
    layoutCrop();
  }
  function layoutCrop() {
    const stage = $('#cropStage'), cv = $('#cropCanvas');
    const sw = stage.clientWidth, sh = stage.clientHeight;
    const { naturalWidth: w, naturalHeight: h } = C.img;
    C.scale = Math.min(sw / w, sh / h);
    const dw = w * C.scale, dh = h * C.scale;
    C.ox = (sw - dw) / 2; C.oy = (sh - dh) / 2;
    const dpr = window.devicePixelRatio || 1;
    cv.width = dw * dpr; cv.height = dh * dpr;
    cv.style.width = dw + 'px'; cv.style.height = dh + 'px';
    cv.style.left = C.ox + 'px'; cv.style.top = C.oy + 'px';
    cv.getContext('2d').drawImage(C.img, 0, 0, cv.width, cv.height);
    drawCropBox();
  }
  function drawCropBox() {
    const b = $('#cropBox'), r = C.rect;
    b.style.left = C.ox + r.x * C.scale + 'px';
    b.style.top = C.oy + r.y * C.scale + 'px';
    b.style.width = r.w * C.scale + 'px';
    b.style.height = r.h * C.scale + 'px';
  }
  (function cropDrag() {
    const box = $('#cropBox');
    let drag = null;
    box.addEventListener('pointerdown', e => {
      e.preventDefault();
      box.setPointerCapture(e.pointerId);
      const h = e.target.classList.contains('h') ? [...e.target.classList].find(c => c.length === 2) : 'move';
      drag = { h, sx: e.clientX, sy: e.clientY, r: { ...C.rect } };
    });
    box.addEventListener('pointermove', e => {
      if (!drag) return;
      const dx = (e.clientX - drag.sx) / C.scale, dy = (e.clientY - drag.sy) / C.scale;
      const W = C.img.naturalWidth, H = C.img.naturalHeight, min = 40 / C.scale;
      let { x, y, w, h } = drag.r;
      if (drag.h === 'move') {
        x = Math.max(0, Math.min(W - w, x + dx)); y = Math.max(0, Math.min(H - h, y + dy));
      } else {
        if (drag.h.includes('w')) { const nx = Math.max(0, Math.min(x + w - min, x + dx)); w += x - nx; x = nx; }
        if (drag.h.includes('e')) { w = Math.max(min, Math.min(W - x, w + dx)); }
        if (drag.h.includes('n')) { const ny = Math.max(0, Math.min(y + h - min, y + dy)); h += y - ny; y = ny; }
        if (drag.h.includes('s')) { h = Math.max(min, Math.min(H - y, h + dy)); }
      }
      C.rect = { x, y, w, h };
      drawCropBox();
    });
    const end = () => { drag = null; };
    box.addEventListener('pointerup', end);
    box.addEventListener('pointercancel', end);
  })();
  window.addEventListener('resize', () => { if ($('#crop').classList.contains('active')) layoutCrop(); });
  $('#cropAll').addEventListener('click', () => {
    C.rect = { x: 0, y: 0, w: C.img.naturalWidth, h: C.img.naturalHeight };
    drawCropBox();
  });
  $('#cropCancel').addEventListener('click', () => {
    if (C.existing) show('editor'); else show('home');
  });
  $('#cropDone').addEventListener('click', async () => {
    const r = C.rect, max = 1400;
    const s = Math.min(1, max / Math.max(r.w, r.h));
    const cv = document.createElement('canvas');
    cv.width = Math.round(r.w * s); cv.height = Math.round(r.h * s);
    cv.getContext('2d').drawImage(C.img, r.x, r.y, r.w, r.h, 0, 0, cv.width, cv.height);
    const blob = await new Promise(res => cv.toBlob(res, 'image/png'));
    if (C.existing) {
      const p = C.existing;
      p.src = blob; p.orig = null;
      p.settings.erased = []; p.settings.merges = []; p.settings.colors = {};
      openPatch(p, true);
    } else {
      const n = (await DB.all()).length + 1;
      const p = {
        id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        name: 'Patch ' + n, created: Date.now(), updated: Date.now(),
        src: blob, orig: null, thumb: '', settings: JSON.parse(JSON.stringify(DEFAULTS)), fitLong: DEFAULTS.widthIn
      };
      openPatch(p, true);
    }
  });

  // ---------- EDITOR ----------
  async function openPatch(p, fresh) {
    // Saved patches keep only the color map (design), never the photo.
    const savedA = !fresh && p.A ? p.A : null;
    if (!fresh) p = { ...p, src: null, orig: null, A: undefined };
    p.settings = Object.assign(JSON.parse(JSON.stringify(DEFAULTS)), p.settings || {});
    S.patch = p; S.A = null; S.Akey = ''; S.B = null; S.selected = -1; S.work = null; S.aiParts = null;
    Z.s = 1; Z.cx = Z.cy = 0.5;
    $('#patchName').value = p.name;
    show('editor');
    switchTab(savedA ? 'colors' : 'shape');
    setMode('pick');
    syncControls();
    busy(true, 'Opening…');
    await nextFrame();
    if (savedA) {
      S.A = savedA; S.Akey = aKey();
      syncPhotoControls();
      await compute(false);
      return;
    }
    try { await loadWork(); } catch (err) {
      console.error(err); busy(false);
      toast('Couldn’t open this patch'); show('home'); renderHome();
      return;
    }
    await compute(true);
    // New patches start with their longest side at the default size (2″)
    if (p.fitLong && S.B) {
      const bb = S.B.bbox;
      if (bb.h > bb.w) { set().widthIn = Math.round(p.fitLong * bb.w / bb.h * 100) / 100; render(); }
      delete p.fitLong;
    }
    if (fresh) { save(true); maybeFirstHelp(); }
  }

  async function loadWork() {
    const img = await loadImage(S.patch.src);
    const s = Math.min(1, WORK_MAX / Math.max(img.naturalWidth, img.naturalHeight));
    const cv = document.createElement('canvas');
    cv.width = Math.max(8, Math.round(img.naturalWidth * s));
    cv.height = Math.max(8, Math.round(img.naturalHeight * s));
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, cv.width, cv.height);
    S.work = ctx.getImageData(0, 0, cv.width, cv.height);
    S.aiParts = null; set().ai = false; // parts belong to the old photo
    syncPhotoControls();
  }
  // Without the photo (a reopened saved patch), photo-based tools can't run.
  function syncPhotoControls() {
    const has = !!S.patch.src;
    $('#restorePhoto').hidden = !(has && S.patch.orig);
    ['#kIn', '#detailIn', '#aiBg', '#recrop', '#aiPatch'].forEach(sel => { $(sel).disabled = !has; });
    syncAiControls();
    $('#noPhotoNote').hidden = has;
  }

  // AI draft on: the model's parts shape the patch; off: the standard colour-first pass
  const aiOn = () => !!(set().ai && S.aiParts);
  const aKey = () => (set().ai ? 'ai|' : '') + set().k + '|' + set().detail;
  async function compute(full) {
    const st = set();
    const key = aKey();
    busy(true, key !== S.Akey || full ? 'Finding colors…' : 'Updating shapes…');
    await nextFrame();
    try {
      if (S.work && (full || key !== S.Akey || !S.A)) {
        S.A = aiOn() ? PatchPipeline.stageAFromParts(S.work, S.aiParts, st.k, st.detail) : PatchPipeline.stageA(S.work, st.k, st.detail);
        S.Akey = key;
      }
      busy(true, 'Tracing outlines…'); await nextFrame();
      S.B = PatchPipeline.stageB(S.A, st);
      S.selected = -1;
      render();
    } catch (err) {
      console.error(err); toast('Something went wrong: ' + err.message);
    }
    busy(false);
  }

  // geometry helpers
  function geo() {
    const B = S.B, st = set();
    const pxPerIn = B.bbox.w / st.widthIn;
    const lw = st.lineMm / 25.4 * pxPerIn;
    const m = lw * 2 + 2;
    return {
      pxPerIn, lw,
      vb: { x: B.bbox.x - m, y: B.bbox.y - m, w: B.bbox.w + 2 * m, h: B.bbox.h + 2 * m },
      wIn: st.widthIn, hIn: B.bbox.h / pxPerIn
    };
  }
  const colorOf = layer => set().colors[layer.label] || S.A.baseColors[layer.label] || '#999';

  function designSVG(opts) {
    opts = Object.assign({ fills: true, lines: true, numbers: false, dark: false, physical: false, maxIn: null, highlight: -1 }, opts);
    const B = S.B, g = geo(), vb = g.vb;
    const line = opts.dark ? '#ffffff' : '#1d1b18';
    let body = '';
    if (opts.dark) body += `<rect x="${vb.x}" y="${vb.y}" width="${vb.w}" height="${vb.h}" fill="#2a2830"/>`;
    if (opts.fills && B.layers.length) {
      body += `<path d="${B.silPath}" fill="${colorOf(B.layers[0])}"/>`;
      for (let i = 1; i < B.layers.length; i++) body += `<path d="${B.layers[i].path}" fill="${colorOf(B.layers[i])}" fill-rule="evenodd"/>`;
    } else if (!opts.dark) {
      body += `<path d="${B.silPath}" fill="#fff"/>`;
    }
    if (opts.lines) {
      body += `<g fill="none" stroke="${line}" stroke-width="${g.lw.toFixed(2)}" stroke-linejoin="round" stroke-linecap="round">`;
      for (const l of B.layers) body += `<path d="${l.path}"/>`;
      body += `<path d="${B.silPath}" stroke-width="${(g.lw * 1.8).toFixed(2)}"/></g>`;
    }
    if (opts.highlight >= 0 && B.layers[opts.highlight]) {
      body += `<path class="hl" d="${B.layers[opts.highlight].path}" fill="none" stroke="#e8553d" stroke-width="${Math.max(2, g.lw * 1.4).toFixed(2)}" stroke-dasharray="${(g.lw * 3).toFixed(1)} ${(g.lw * 2).toFixed(1)}"/>`;
    }
    if (opts.numbers) body += numbersSVG(g, opts.dark, opts.numberMap);
    let size = '';
    if (opts.physical) {
      let wi = vb.w / g.pxPerIn, hi = vb.h / g.pxPerIn;
      if (opts.maxIn) { const f = Math.min(1, opts.maxIn[0] / wi, opts.maxIn[1] / hi); wi *= f; hi *= f; }
      size = `width="${wi.toFixed(3)}in" height="${hi.toFixed(3)}in"`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb.x} ${vb.y} ${vb.w} ${vb.h}" ${size} preserveAspectRatio="xMidYMid meet">${body}</svg>`;
  }

  function numbersSVG(g, dark, map) {
    const fs = Math.max(6, 0.16 * g.pxPerIn);
    let out = '';
    const seen = new Map();
    for (const n of S.B.numbers) {
      if (n.r < fs * 0.55) continue;
      out += `<g><circle cx="${n.x}" cy="${n.y}" r="${(fs * 0.62).toFixed(1)}" fill="${dark ? '#2a2830' : '#fff'}" stroke="${dark ? '#fff' : '#1d1b18'}" stroke-width="${(fs * 0.08).toFixed(2)}"/>` +
        `<text x="${n.x}" y="${n.y}" font-size="${fs.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="-apple-system,Helvetica,Arial,sans-serif" font-weight="700" fill="${dark ? '#fff' : '#1d1b18'}">${(map ? map[n.layer] : n.layer) + 1}</text></g>`;
      seen.set(n.layer, true);
    }
    return out;
  }

  function render() {
    if (!S.B) return;
    const st = set();
    $('#stage').innerHTML = designSVG({ dark: st.style === 'dark', highlight: S.selected });
    applyZoom();
    $('#stageWrap').classList.toggle('dark', st.style === 'dark');
    $('#styleToggle').textContent = st.style === 'dark' ? '◑ Light' : '◐ Dark';
    $('#undoErase').disabled = !st.erased.length;
    const g = geo();
    $('#sizeBadge').textContent = `${g.wIn.toFixed(2)}″ × ${g.hIn.toFixed(2)}″`;
    syncSize();
    renderColors();
  }

  function syncSize() {
    const g = geo();
    if (document.activeElement !== $('#wIn')) $('#wIn').value = g.wIn.toFixed(2);
    if (document.activeElement !== $('#hIn')) $('#hIn').value = g.hIn.toFixed(2);
    $('#sizeSlider').value = set().widthIn;
    $('#cmText').textContent = `${(g.wIn * 2.54).toFixed(1)} × ${(g.hIn * 2.54).toFixed(1)} cm`;
  }

  function syncControls() {
    const st = set();
    $('#kIn').value = st.k; $('#kOut').textContent = st.k;
    $('#detailIn').value = st.detail; $('#detailOut').textContent = ['', 'Simple', 'Low', 'Medium', 'High', 'Max'][st.detail];
    $('#lineMm').value = st.lineMm; $('#lineOut').textContent = st.lineMm.toFixed(1) + ' mm';
    $('#allowance').value = String(st.allowance);
    $('#mirror').checked = !!st.mirror;
    syncPieces();
  }

  function renderColors() {
    syncPieces();
    const B = S.B;
    $('#colorList').innerHTML = B.layers.map((l, i) => {
      const c = colorOf(l);
      const others = B.layers.filter(o => o !== l).map(o => `<option value="${o.label}">piece ${B.layers.indexOf(o) + 1}</option>`).join('');
      return `<div class="crow${S.selected === i ? ' sel' : ''}" data-i="${i}">
        <label class="sw" style="background:${c}"><input type="color" value="${c}" data-label="${l.label}" aria-label="Color for piece ${i + 1}"></label>
        <div class="cinfo"><b>Piece ${i + 1}${i === 0 ? ' · base' : ''}</b><span>${c.toUpperCase()} · ${(l.area * 100).toFixed(0)}%</span></div>
        <select data-merge="${l.label}" aria-label="Combine piece ${i + 1} with another piece"><option value="">Combine with…</option>${others}</select>
      </div>`;
    }).join('');
  }
  $('#colorList').addEventListener('input', e => {
    const inp = e.target.closest('input[type=color]'); if (!inp) return;
    set().colors[inp.dataset.label] = inp.value;
    inp.parentElement.style.background = inp.value;
    $('#stage').innerHTML = designSVG({ dark: set().style === 'dark', highlight: S.selected });
    applyZoom();
    save();
  });
  $('#colorList').addEventListener('change', e => {
    const inp = e.target.closest('input[type=color]');
    if (inp) { renderColors(); return; }
    const sel = e.target.closest('select[data-merge]'); if (!sel || sel.value === '') return;
    const from = +sel.dataset.merge, to = +sel.value;
    set().merges.push([from, to]);
    delete set().colors[from];
    compute(false); save();
  });
  $('#colorList').addEventListener('click', e => {
    const row = e.target.closest('.crow');
    if (!row || e.target.closest('select,input')) return;
    S.selected = S.selected === +row.dataset.i ? -1 : +row.dataset.i;
    render();
  });
  $('#resetColors').addEventListener('click', () => {
    if (!Object.keys(set().colors).length && !set().merges.length) { toast('Colors are already the originals'); return; }
    if (!confirm('Put back the original colors and split combined pieces?')) return;
    set().colors = {}; set().merges = []; compute(false); save();
  });

  // tap on design

  // ---------- zoom & pan (preview only; exports are unaffected) ----------
  // Zoom changes the preview SVG's viewBox, so tap-to-select keeps working via getScreenCTM.
  const Z = { s: 1, cx: 0.5, cy: 0.5 }, ZMAX = 8;
  let multiTouch = false;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const stageSvg = () => $('#stage svg');
  function baseVB(svg) {
    if (!svg.dataset.vb) svg.dataset.vb = svg.getAttribute('viewBox');
    const [x, y, w, h] = svg.dataset.vb.split(/[\s,]+/).map(Number);
    return { x, y, w, h };
  }
  function applyZoom() {
    const svg = stageSvg(); if (!svg) return;
    const b = baseVB(svg), half = 0.5 / Z.s;
    Z.cx = clamp(Z.cx, half, 1 - half); Z.cy = clamp(Z.cy, half, 1 - half);
    const w = b.w / Z.s, h = b.h / Z.s;
    svg.setAttribute('viewBox', `${b.x + Z.cx * b.w - w / 2} ${b.y + Z.cy * b.h - h / 2} ${w} ${h}`);
    $('#zoomReset').textContent = Math.round(Z.s * 100) + '%';
    $('#zoomOut').disabled = Z.s <= 1; $('#zoomIn').disabled = Z.s >= ZMAX;
    $('#stageWrap').classList.toggle('zoomed', Z.s > 1);
  }
  function resetZoom() { Z.s = 1; Z.cx = Z.cy = 0.5; applyZoom(); }
  function toUser(svg, cx, cy) {
    const pt = svg.createSVGPoint(); pt.x = cx; pt.y = cy;
    return pt.matrixTransform(svg.getScreenCTM().inverse());
  }
  // Zoom by factor f, keeping the design point under (clientX, clientY) in place.
  function zoomAt(clientX, clientY, f) {
    const svg = stageSvg(); if (!svg) return;
    const b = baseVB(svg), p = toUser(svg, clientX, clientY);
    const px = (p.x - b.x) / b.w, py = (p.y - b.y) / b.h;
    const ns = clamp(Z.s * f, 1, ZMAX);
    const fx = (px - (Z.cx - 0.5 / Z.s)) * Z.s, fy = (py - (Z.cy - 0.5 / Z.s)) * Z.s;
    Z.cx = px - fx / ns + 0.5 / ns; Z.cy = py - fy / ns + 0.5 / ns; Z.s = ns;
    applyZoom();
  }
  function panBy(dx, dy) {
    const svg = stageSvg(); if (!svg || Z.s <= 1) return;
    const b = baseVB(svg), m = svg.getScreenCTM();
    Z.cx -= dx / m.a / b.w; Z.cy -= dy / m.d / b.h;
    applyZoom();
  }
  function zoomCenter(f) {
    const r = $('#stage').getBoundingClientRect();
    zoomAt(r.left + r.width / 2, r.top + r.height / 2, f);
  }
  $('#zoomIn').addEventListener('click', () => zoomCenter(1.5));
  $('#zoomOut').addEventListener('click', () => zoomCenter(1 / 1.5));
  $('#zoomReset').addEventListener('click', resetZoom);
  (function zoomGestures() {
    const stage = $('#stage'), pts = new Map();
    let last = null; // {x, y, d} midpoint and spread of the active pointers
    const snap = () => {
      const a = [...pts.values()];
      const x = a.reduce((s, p) => s + p.x, 0) / a.length, y = a.reduce((s, p) => s + p.y, 0) / a.length;
      const d = a.length > 1 ? Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) : 0;
      return { x, y, d };
    };
    stage.addEventListener('pointerdown', e => {
      if (!pts.size) multiTouch = false;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size > 1) multiTouch = true;
      last = snap();
    });
    stage.addEventListener('pointermove', e => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const now = snap();
      if (pts.size > 1 && last.d && now.d) zoomAt(now.x, now.y, now.d / last.d);
      panBy(now.x - last.x, now.y - last.y);
      last = now;
    });
    const end = e => { pts.delete(e.pointerId); last = pts.size ? snap() : null; };
    stage.addEventListener('pointerup', end);
    stage.addEventListener('pointercancel', end);
    stage.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') end(e); });
    stage.addEventListener('wheel', e => {
      e.preventDefault();
      zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
    }, { passive: false });
    stage.addEventListener('dblclick', e => { if (Z.s > 1) resetZoom(); else zoomAt(e.clientX, e.clientY, 2.5); });
    // iOS Safari: stop the page itself from pinch-zooming over the stage
    stage.addEventListener('gesturestart', e => e.preventDefault());
  })();

  (function stageTap() {
    const stage = $('#stage');
    let down = null;
    stage.addEventListener('pointerdown', e => { down = { x: e.clientX, y: e.clientY }; });
    stage.addEventListener('pointerup', e => {
      if (!down || !S.B || multiTouch) { down = null; return; }
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y); down = null;
      if (moved > 10) return;
      const svg = stage.querySelector('svg'); if (!svg) return;
      const pt = svg.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY;
      const p = pt.matrixTransform(svg.getScreenCTM().inverse());
      const x = Math.floor(p.x), y = Math.floor(p.y), B = S.B;
      if (x < 0 || y < 0 || x >= B.w || y >= B.h) return;
      const L = B.lab[y * B.w + x];
      if (S.mode === 'erase') {
        if (L < 0) { toast('That spot is already empty'); return; }
        set().erased.push([x / (B.w - 1), y / (B.h - 1)]);
        compute(false); save();
        toast('Piece erased. Tap ↶ Undo to bring it back.');
      } else {
        const i = B.layers.findIndex(l => l.label === L);
        S.selected = i;
        render();
        if (i < 0) toast('That spot is empty. Tap a colored piece.');
        if (i >= 0) {
          switchTab('colors');
          const row = $(`.crow[data-i="${i}"]`); row && row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
      }
    });
  })();

  const MODE_HINT = {
    pick: 'Tap any piece of the design to select it and change its color.',
    erase: 'Erase is on: each piece you tap is removed. Switch back to 🎨 Select piece when you’re done.'
  };
  function setMode(m) {
    S.mode = m;
    $$('.seg button').forEach(x => { const on = x.dataset.mode === m; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on); });
    $('#stageWrap').classList.toggle('erasing', m === 'erase');
    $('#modeHint').textContent = MODE_HINT[m];
    $('#modeHint').classList.toggle('erase', m === 'erase');
  }
  $$('.seg button').forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('#undoErase').addEventListener('click', () => {
    if (!set().erased.length) { toast('Nothing to undo'); return; }
    set().erased.pop(); compute(false); save();
  });

  function switchTab(t) {
    S.tab = t;
    $$('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
    $$('.panel').forEach(p => p.classList.toggle('on', p.dataset.panel === t));
  }
  $$('.tabs button').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  // "Next" buttons walk beginners through the tabs in order
  (function nextButtons() {
    const order = $$('.tabs button').map(b => b.dataset.tab);
    order.slice(0, -1).forEach((t, i) => {
      const nxt = order[i + 1];
      const label = $(`.tabs [data-tab="${nxt}"]`).lastChild.textContent.trim();
      const b = document.createElement('button');
      b.className = 'ghost next-btn'; b.textContent = `Next: ${label} ›`;
      b.addEventListener('click', () => { switchTab(nxt); $(`.panel[data-panel="${nxt}"]`).scrollTop = 0; });
      $(`.panel[data-panel="${t}"]`).appendChild(b);
    });
  })();

  // help sheet (shown once automatically, then from the ? button)
  const HELP_KEY = 'pm-help-seen';
  function openHelp() { $('#help').hidden = false; $('#helpDone').focus(); }
  function closeHelp() {
    $('#help').hidden = true;
    try { localStorage.setItem(HELP_KEY, '1'); } catch (e) { /* private mode */ }
  }
  $('#helpBtn').addEventListener('click', openHelp);
  $('#helpClose').addEventListener('click', closeHelp);
  $('#helpDone').addEventListener('click', closeHelp);
  $('#help').addEventListener('click', e => { if (e.target.id === 'help') closeHelp(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#help').hidden) closeHelp(); });
  function maybeFirstHelp() {
    let seen = false;
    try { seen = !!localStorage.getItem(HELP_KEY); } catch (e) { seen = true; }
    if (!seen) openHelp();
  }

  // size
  function setWidth(w) {
    w = Math.max(1, Math.min(24, w));
    set().widthIn = Math.round(w * 100) / 100;
    render(); save();
  }
  $('#wIn').addEventListener('change', e => { const v = parseFloat(e.target.value); if (v > 0) setWidth(v); });
  $('#hIn').addEventListener('change', e => {
    const v = parseFloat(e.target.value); if (!(v > 0)) return;
    setWidth(v * S.B.bbox.w / S.B.bbox.h);
  });
  $('#sizeSlider').addEventListener('input', e => setWidth(parseFloat(e.target.value)));
  $('#sizeChips').addEventListener('click', e => {
    const b = e.target.closest('[data-long]'); if (!b) return;
    const L = +b.dataset.long, bb = S.B.bbox;
    setWidth(bb.w >= bb.h ? L : L * bb.w / bb.h);
  });
  $('#lineMm').addEventListener('input', e => {
    set().lineMm = parseFloat(e.target.value);
    $('#lineOut').textContent = set().lineMm.toFixed(1) + ' mm';
    render(); save();
  });

  // shape
  let shapeT;
  $('#kIn').addEventListener('input', e => { $('#kOut').textContent = e.target.value; });
  $('#kIn').addEventListener('change', e => {
    set().k = +e.target.value; set().merges = []; set().colors = {};
    clearTimeout(shapeT); shapeT = setTimeout(() => { compute(false); save(); }, 50);
  });
  $('#detailIn').addEventListener('input', e => { $('#detailOut').textContent = ['', 'Simple', 'Low', 'Medium', 'High', 'Max'][+e.target.value]; });
  $('#detailIn').addEventListener('change', e => {
    set().detail = +e.target.value;
    clearTimeout(shapeT); shapeT = setTimeout(() => { compute(false); save(); }, 50);
  });
  $('#styleToggle').addEventListener('click', () => {
    set().style = set().style === 'dark' ? 'light' : 'dark'; render(); save();
  });
  $('#patchName').addEventListener('input', e => { S.patch.name = e.target.value || 'Untitled patch'; save(); });
  $('#recrop').addEventListener('click', () => { if (S.patch.src) startCrop(S.patch.orig || S.patch.src, S.patch); });
  $('#edBack').addEventListener('click', async () => { await save(true); show('home'); renderHome(); });

  // Background removal: AI model (downloaded once from CDN, then cached by sw.js), with an
  // on-device fallback when the model can't load (offline, blocked CDN, low memory, old browser).
  const BG_LIB = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm';
  const BG_STALL_MS = 90000; // give up if the model stops making progress for this long
  let bgRunning = false;

  function aiRemoveBackground(src) {
    return new Promise((resolve, reject) => {
      let stallT;
      const poke = () => { clearTimeout(stallT); stallT = setTimeout(() => reject(new Error('AI background remover timed out')), BG_STALL_MS); };
      const done = f => v => { clearTimeout(stallT); f(v); };
      poke();
      (async () => {
        if (typeof WebAssembly !== 'object') throw new Error('WebAssembly not supported');
        const mod = await import(BG_LIB);
        poke();
        return mod.removeBackground(src, {
          model: 'isnet_quint8', // ~44 MB: half the default model's download and memory (matters on iPhone)
          output: { format: 'image/png' },
          progress: (key, cur, tot) => {
            poke();
            if (key.startsWith('fetch:/models')) busy(true, `Downloading AI model… ${tot ? Math.round(cur / tot * 100) : 0}%`);
            else if (key.startsWith('fetch:')) busy(true, 'Loading background remover…');
            else if (key.startsWith('compute:')) busy(true, 'Removing background…');
          }
        });
      })().then(done(resolve), done(reject));
    });
  }

  async function simpleRemoveBackground(src) {
    const img = await loadImage(src);
    const cv = document.createElement('canvas');
    cv.width = img.naturalWidth; cv.height = img.naturalHeight;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const id = ctx.getImageData(0, 0, cv.width, cv.height);
    if (!PatchPipeline.removeBackgroundSimple(id)) return null;
    ctx.putImageData(id, 0, 0);
    return new Promise(res => cv.toBlob(res, 'image/png'));
  }

  async function applyNewSrc(blob) {
    S.patch.orig = S.patch.orig || S.patch.src;
    S.patch.src = blob;
    set().erased = [];
    await loadWork(); await compute(true); save();
  }

  $('#aiBg').addEventListener('click', async () => {
    if (bgRunning || !S.patch) return;
    bgRunning = true;
    const src = S.patch.src;
    busy(true, 'Loading background remover…');
    try {
      let out = null, aiErr = null;
      try { out = await aiRemoveBackground(src); } catch (err) { aiErr = err; console.error('AI background removal failed:', err); }
      if (S.patch.src !== src) { busy(false); return; } // photo changed meanwhile
      if (out) {
        await applyNewSrc(out);
        toast('Background removed');
        return;
      }
      busy(true, 'Removing background (quick mode)…');
      await nextFrame();
      out = await simpleRemoveBackground(src);
      if (out) {
        await applyNewSrc(out);
        toast((navigator.onLine === false ? 'Offline: ' : 'AI unavailable: ') + 'used quick removal. Check the edges, or use ✂️ Erase piece.');
      } else {
        busy(false);
        toast('Couldn’t remove the background' + (navigator.onLine === false ? ' (offline)' : '') + '. Try ✂️ Erase piece instead.');
      }
      if (aiErr && !out) console.warn('Quick removal found no plain background either');
    } catch (err) {
      console.error(err); busy(false);
      toast('Background removal failed. Try ✂️ Erase piece instead.');
    } finally {
      bgRunning = false;
    }
  });
  // ---------- AI patch: a first draft from an on-device model ----------
  // Cuts out the background (same AI as above) if it hasn't been, then a "segment
  // anything" model finds the object's parts. You can tweak the draft like any patch,
  // or switch back to the standard version at any time.
  let aiRunning = false;
  function syncAiControls() {
    const on = !!(S.patch && set().ai && S.aiParts);
    $('#aiPatch').textContent = on ? '✨ AI draft is on' : '✨ Make AI draft';
    $('#aiPatch').classList.toggle('secondary', !on);
    $('#aiOff').hidden = !on;
  }
  const hasCutout = id => { for (let i = 3; i < id.data.length; i += 16) if (id.data[i] < 128) return true; return false; };
  $('#aiPatch').addEventListener('click', async () => {
    if (aiRunning || !S.patch || !S.work) return;
    if (set().ai && S.aiParts) return; // already on
    aiRunning = true;
    const src0 = S.patch.src;
    try {
      if (!hasCutout(S.work)) {
        busy(true, 'Removing background…');
        let out = null;
        try { out = await aiRemoveBackground(S.patch.src); } catch (err) { console.warn('AI patch: background removal skipped', err); }
        if (S.patch.src !== src0) return;
        if (out) { S.patch.orig = S.patch.orig || S.patch.src; S.patch.src = out; await loadWork(); }
      }
      const work = S.work;
      const parts = await AIPatch.findParts(work, msg => busy(true, msg));
      if (S.work !== work) return; // photo changed meanwhile
      if (!parts) { busy(false); toast('The AI couldn’t find clear parts. Keeping the standard version.'); return; }
      S.aiParts = parts; set().ai = true;
      await compute(true); save();
      toast('AI draft ready. Tweak it like any patch, or tap “Use standard version”.');
    } catch (err) {
      console.error('AI patch failed:', err); busy(false);
      toast((navigator.onLine === false ? 'Offline: ' : '') + 'AI draft unavailable. Keeping the standard version.');
    } finally {
      aiRunning = false; syncAiControls(); syncPhotoControls();
    }
  });
  $('#aiOff').addEventListener('click', async () => {
    set().ai = false; syncAiControls(); await compute(true); save();
  });
  $('#restorePhoto').addEventListener('click', async () => {
    if (!S.patch.orig) return;
    S.patch.src = S.patch.orig; S.patch.orig = null;
    await loadWork(); await compute(true); save();
  });

  // ---------- saving ----------
  const packA = A => A && { w: A.w, h: A.h, k: A.k, labels: A.labels, baseColors: A.baseColors, text: A.text, sal: A.sal };
  let saveT;
  function save(now) {
    clearTimeout(saveT);
    const run = async () => {
      if (!S.patch || !S.B) return;
      S.patch.updated = Date.now();
      try { S.patch.thumb = (await renderCanvas(240, {})).toDataURL('image/png'); } catch (e) { /* ignore */ }
      const p = S.patch;
      try {
        await DB.put({
          id: p.id, name: p.name, created: p.created, updated: p.updated, thumb: p.thumb,
          settings: p.settings, A: packA(S.A)
          // Photos (src/orig) are deliberately NOT saved: only the flat color map used to draw the design.
        });
      } catch (err) {
        console.error('Save failed:', err);
        toast(err && err.name === 'QuotaExceededError' ? 'Storage full: delete old patches to keep saving' : 'Couldn’t save this patch');
      }
    };
    if (now) return run();
    saveT = setTimeout(run, 700);
  }

  // ---------- canvas rendering (PNG / PSD / thumbs) ----------
  function canvasFor(maxPx, scaleOverride) {
    const g = geo();
    const sc = scaleOverride || maxPx / Math.max(g.vb.w, g.vb.h);
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(g.vb.w * sc)); cv.height = Math.max(1, Math.round(g.vb.h * sc));
    const ctx = cv.getContext('2d');
    ctx.setTransform(sc, 0, 0, sc, -g.vb.x * sc, -g.vb.y * sc);
    return { cv, ctx, g };
  }
  function paint(ctx, g, { fills = true, lines = true, dark = false, bg = true, only = null }) {
    const B = S.B, vb = g.vb;
    if (bg) { ctx.fillStyle = dark ? '#2a2830' : '#ffffff'; ctx.fillRect(vb.x, vb.y, vb.w, vb.h); }
    if (fills) {
      B.layers.forEach((l, i) => {
        if (only !== null && only !== i) return;
        ctx.fillStyle = colorOf(l);
        ctx.fill(new Path2D(i === 0 ? B.silPath : l.path), 'evenodd');
      });
    }
    if (lines) {
      ctx.strokeStyle = dark ? '#ffffff' : '#1d1b18';
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.lineWidth = g.lw;
      for (const l of B.layers) ctx.stroke(new Path2D(l.path));
      ctx.lineWidth = g.lw * 1.8;
      ctx.stroke(new Path2D(B.silPath));
    }
  }
  async function renderCanvas(maxPx, opts) {
    const { cv, ctx, g } = canvasFor(maxPx);
    paint(ctx, g, Object.assign({ dark: set().style === 'dark' }, opts));
    return cv;
  }
  function printScale() {
    // 300 dpi, capped for iPhone memory
    const g = geo();
    let sc = 300 / g.pxPerIn;
    const maxSide = 3600;
    if (Math.max(g.vb.w, g.vb.h) * sc > maxSide) sc = maxSide / Math.max(g.vb.w, g.vb.h);
    return sc;
  }
  // Physical resolution (pixels per inch) of a canvas rendered at scale sc.
  const dpiFor = sc => sc * geo().pxPerIn;

  // PNG has no size in inches unless it carries a pHYs chunk; without it apps assume 72 dpi.
  const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = bytes => { let c = 0xffffffff; for (const b of bytes) c = CRC_T[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  async function pngWithDpi(blob, dpi) {
    const src = new Uint8Array(await blob.arrayBuffer());
    const ppm = Math.round(dpi / 0.0254);
    const chunk = new Uint8Array(21), dv = new DataView(chunk.buffer);
    dv.setUint32(0, 9); chunk.set([0x70, 0x48, 0x59, 0x73], 4); // 'pHYs'
    dv.setUint32(8, ppm); dv.setUint32(12, ppm); chunk[16] = 1; // unit: metre
    dv.setUint32(17, crc32(chunk.subarray(4, 17)));
    const at = 8 + 25; // after signature + IHDR
    const out = new Uint8Array(src.length + chunk.length);
    out.set(src.subarray(0, at)); out.set(chunk, at); out.set(src.subarray(at), at + chunk.length);
    return new Blob([out], { type: 'image/png' });
  }
  const fname = ext => (S.patch.name || 'patch').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') + '.' + ext;

  async function shareOrDownload(blob, filename) {
    const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: filename }); return; }
      catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  }

  $('#pngBtn').addEventListener('click', async () => {
    busy(true, 'Making PNG…'); await nextFrame();
    const sc = printScale();
    const { cv, ctx, g } = canvasFor(0, sc);
    paint(ctx, g, { dark: set().style === 'dark' });
    const blob = await pngWithDpi(await new Promise(r => cv.toBlob(r, 'image/png')), dpiFor(sc));
    busy(false);
    shareOrDownload(blob, fname('png'));
  });
  $('#svgBtn').addEventListener('click', () => {
    const svg = designSVG({ dark: set().style === 'dark', physical: true });
    shareOrDownload(new Blob([svg], { type: 'image/svg+xml' }), fname('svg'));
  });

  function loadScript(src) {
    return new Promise((res, rej) => {
      if ([...document.scripts].some(s => s.src.endsWith(src))) return res();
      const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('load ' + src));
      document.head.appendChild(s);
    });
  }
  $('#psdBtn').addEventListener('click', async () => {
    busy(true, 'Building layers…'); await nextFrame();
    try {
      await loadScript('vendor/ag-psd.min.js');
      const sc = printScale(), dark = set().style === 'dark';
      const mk = opts => { const { cv, ctx, g } = canvasFor(0, sc); paint(ctx, g, opts); return cv; };
      const B = S.B;
      const children = [{ name: 'Background', canvas: mk({ fills: false, lines: false, dark, bg: true }) }];
      B.layers.forEach((l, i) => children.push({
        name: `Piece ${i + 1} ${colorOf(l).toUpperCase()}`,
        canvas: mk({ only: i, lines: false, bg: false })
      }));
      children.push({ name: 'Outline', canvas: mk({ fills: false, lines: true, dark, bg: false }) });
      const comp = mk({ dark });
      const dpi = dpiFor(sc);
      const resolutionInfo = { horizontalResolution: dpi, horizontalResolutionUnit: 'PPI', widthUnit: 'Inches',
        verticalResolution: dpi, verticalResolutionUnit: 'PPI', heightUnit: 'Inches' };
      const buf = window.agPsd.writePsd({ width: comp.width, height: comp.height, canvas: comp, children, imageResources: { resolutionInfo } });
      busy(false);
      await shareOrDownload(new Blob([buf], { type: 'image/vnd.adobe.photoshop' }), fname('psd'));
      toast('Tip: in the share sheet choose Procreate, or “Save to Files”.');
    } catch (err) {
      console.error(err); busy(false); toast('PSD export failed: ' + err.message);
    }
  });

  $('#allowance').addEventListener('change', e => { set().allowance = parseFloat(e.target.value); save(); });
  $('#mirror').addEventListener('change', e => { set().mirror = e.target.checked; save(); });
  $('#pieces').addEventListener('change', e => { set().pieces = parseInt(e.target.value, 10) || 0; save(); });
  // Fill the piece-count menu: 1 up to every color in the design.
  function syncPieces() {
    const n = S.B ? S.B.layers.length : 0, sel = $('#pieces');
    if (!sel || !n) return;
    let opts = `<option value="0">All ${n} (one per color)</option>`;
    for (let i = n - 1; i >= 1; i--) opts += `<option value="${i}">${i}</option>`;
    sel.innerHTML = opts;
    const want = set().pieces;
    sel.value = want > 0 && want < n ? String(want) : '0';
  }

  // sRGB hex -> CIE Lab, to judge how alike two fabric colors look.
  function hexLab(hex) {
    const v = parseInt(hex.slice(1), 16);
    const lin = c => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
    const r = lin(v >> 16 & 255), g = lin(v >> 8 & 255), b = lin(v & 255);
    const f = t => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
    const x = f((r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047), y = f(r * 0.2126 + g * 0.7152 + b * 0.0722), z = f((r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883);
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
  }
  // Group the design's colors into `count` template pieces, joining the most alike colors first.
  // Each group keeps the color of its biggest member and stacks where its lowest member was.
  function pieceGroups(count) {
    const B = S.B, n = B.layers.length;
    let groups = B.layers.map((l, i) => ({ members: [i], area: l.area, lab: hexLab(colorOf(l)) }));
    count = count > 0 ? Math.min(count, n) : n;
    while (groups.length > count) {
      let best = [0, 1], bd = Infinity;
      for (let a = 0; a < groups.length; a++) for (let b = a + 1; b < groups.length; b++) {
        const p = groups[a].lab, q = groups[b].lab;
        const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
        if (d < bd) { bd = d; best = [a, b]; }
      }
      const [a, b] = best, A = groups[a], G = groups[b], area = A.area + G.area;
      A.lab = A.lab.map((v, k) => (v * A.area + G.lab[k] * G.area) / area);
      A.members = A.members.concat(G.members); A.area = area;
      groups.splice(b, 1);
    }
    groups.forEach(gr => gr.members.sort((x, y) => x - y));
    groups.sort((x, y) => x.members[0] - y.members[0]);
    const map = new Array(n);
    const out = groups.map((gr, gi) => {
      gr.members.forEach(m => { map[m] = gi; });
      const big = gr.members.reduce((x, y) => (B.layers[y].area > B.layers[x].area ? y : x));
      const N = B.w * B.h, mask = new Uint8Array(N);
      for (const m of gr.members) { const mm = B.masks[m]; for (let i = 0; i < N; i++) if (mm[i]) mask[i] = 1; }
      return { color: colorOf(B.layers[big]), colors: gr.members.map(m => colorOf(B.layers[m])),
        path: gr.members[0] === 0 ? B.silPath : gr.members.map(m => B.layers[m].path).join(' '), mask };
    });
    return { groups: out, map };
  }

  // ---------- print sheets ----------
  async function doPrint(build, msg) {
    busy(true, msg); await nextFrame();
    try { build(); } catch (err) { console.error(err); busy(false); toast('Print failed: ' + err.message); return; }
    busy(false);
    await nextFrame();
    window.print();
  }
  $('#printBtn').addEventListener('click', () => doPrint(buildPrint, 'Getting ready to print…'));
  $('#templatesBtn').addEventListener('click', () => doPrint(buildTemplates, 'Making templates…'));

  // Page margin 0 stops the browser adding its own header and footer (date, title, URL, page numbers);
  // the margin is put back as padding on each page instead.
  function setPrintPage(size, marginIn, pageH) {
    let style = $('#printPageStyle');
    if (!style) { style = document.createElement('style'); style.id = 'printPageStyle'; document.head.appendChild(style); }
    style.textContent = `@media print { @page { size: ${size}; margin: 0; }
      html, body { margin: 0 !important; padding: 0 !important; }
      #print .page { padding: ${marginIn}in; box-sizing: border-box; }
      ${pageH ? `#print .page.sheet { height: ${(pageH - 0.02).toFixed(3)}in; position: relative; overflow: hidden; }
      #print .page.solo { height: ${(pageH - 0.02).toFixed(3)}in; overflow: hidden; display: flex; align-items: center; justify-content: center; }` : ''} }`;
  }
  function buildPrint() {
    const g = geo(), vb = g.vb;
    const wi = vb.w / g.pxPerIn, hi = vb.h / g.pxPerIn;
    const M = 0.4; // page margin (inches)
    const fits = (pw, ph) => wi <= pw - 2 * M && hi <= ph - 2 * M;
    // Letter if it fits, else landscape Letter, else a page sized to the patch (never shrink it).
    const [page, pageH] = fits(8.5, 11) ? ['letter portrait', 11] : fits(11, 8.5) ? ['letter landscape', 8.5]
      : [`${(wi + 2 * M).toFixed(3)}in ${(hi + 2 * M).toFixed(3)}in`, hi + 2 * M];
    setPrintPage(page, M, pageH);
    $('#print').innerHTML = `<div class="page solo"><div class="art">${designSVG({ physical: true })}</div></div>`;
  }

  // Cutting templates: the whole patch (numbered, as the placement guide), every piece and the
  // backing, all at true size, packed onto as few Letter pages as possible.
  function buildTemplates() {
    const B = S.B, st = set(), g = geo(), vb = g.vb, ppi = g.pxPerIn;
    const lwThin = Math.max(0.6, 0.012 * ppi);
    const allowPx = Math.round(st.allowance * ppi);
    const P = pieceGroups(st.pieces), GR = P.groups, NP = GR.length;
    const T = PatchPipeline.templates({ w: B.w, h: B.h, sil: B.sil, masks: GR.map(gr => gr.mask) }, allowPx);
    const dash = `stroke="#555" stroke-width="${lwThin}" stroke-dasharray="${lwThin * 4} ${lwThin * 3}"`;
    const cut = `stroke="#000" stroke-width="${(lwThin * 1.6).toFixed(2)}"`;

    // Each item: SVG content in grid px, the path(s) that set its size, and a short label.
    const items = [{
      label: `Whole patch · ${g.wIn.toFixed(2)}″ wide · lay pieces 1 to ${NP}`,
      body: designSVG({ numbers: true, numberMap: P.map }).replace(/^<svg[^>]*>|<\/svg>$/g, ''),
      box: { x: vb.x, y: vb.y, w: vb.w, h: vb.h }, mirror: false
    }];
    GR.forEach((gr, i) => items.push({
      label: `${i + 1} · ${gr.color.toUpperCase()}${i === 0 ? ' · base' : ''}${gr.colors.length > 1 ? ` · +${gr.colors.length - 1} colors` : ''}`,
      body: `<path d="${gr.path}" fill="${gr.color}" fill-opacity="0.22" fill-rule="evenodd" ${dash}/><path d="${T.pieces[i]}" fill="none" fill-rule="evenodd" ${cut}/>`,
      measure: T.pieces[i] + ' ' + gr.path, mirror: st.mirror
    }));
    items.push({
      label: 'Backing · trim to dashed line after stitching',
      body: `<path d="${B.silPath}" fill="none" ${dash}/><path d="${T.backing}" fill="none" ${cut}/>`,
      measure: T.backing, mirror: st.mirror
    });

    // Measure the pieces' real extents, so small pieces take little paper.
    const probe = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    probe.setAttribute('style', 'position:absolute;left:-9999px;top:0;width:10px;height:10px;visibility:hidden');
    document.body.appendChild(probe);
    for (const it of items) {
      if (it.box) continue;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', it.measure); probe.appendChild(path);
      const r = path.getBBox(), pad = lwThin * 2;
      it.box = { x: r.x - pad, y: r.y - pad, w: r.width + 2 * pad, h: r.height + 2 * pad };
    }
    probe.remove();

    const LABEL = 0.17, GAP = 0.12, M = 0.3; // inches
    for (const it of items) { it.wi = it.box.w / ppi; it.hi = it.box.h / ppi + LABEL; }
    // Letter, unless an item is too big even turned sideways: then a page big enough for it.
    let PW = 8.5, PH = 11;
    const big = items.filter(it => !(it.wi <= PW - 2 * M && it.hi <= PH - 2 * M) && !(it.hi - LABEL + LABEL <= PW - 2 * M && it.wi + LABEL <= PH - 2 * M));
    for (const it of big) { PW = Math.max(PW, it.wi + 2 * M); PH = Math.max(PH, it.hi + 2 * M); }
    const AW = PW - 2 * M, AH = PH - 2 * M;
    // Shelf packing: each item goes on the first shelf or page with room. A few orders and
    // turning rules are tried, and the layout with the fewest pages (then least height) wins.
    const pack = (rule, order) => {
      for (const it of items) {
        const rw = it.hi - LABEL, rh = it.wi + LABEL;
        const fitsUp = it.wi <= AW && it.hi <= AH, fitsSide = rw <= AW && rh <= AH;
        const side = !fitsUp || (fitsSide && (rule === 'flat' ? rh < it.hi : rule === 'tall' ? rh > it.hi : false));
        it.w = side ? rw : it.wi; it.h = side ? rh : it.hi;
        it._rot = side;
      }
      const pages = [];
      for (const it of items.slice().sort(order)) {
        let placed = false;
        for (const pg of pages) {
          for (const sh of pg.shelves) {
            if (it.h <= sh.h + 1e-6 && sh.x + it.w <= AW + 1e-6) { it._x = sh.x; it._y = sh.y; sh.x += it.w + GAP; placed = true; break; }
          }
          if (!placed && pg.y + it.h <= AH + 1e-6) {
            it._x = 0; it._y = pg.y; pg.shelves.push({ y: pg.y, h: it.h, x: it.w + GAP }); pg.y += it.h + GAP; placed = true;
          }
          if (placed) { pg.items.push(it); break; }
        }
        if (!placed) { it._x = 0; it._y = 0; pages.push({ y: it.h + GAP, shelves: [{ y: 0, h: it.h, x: it.w + GAP }], items: [it] }); }
      }
      return { pages: pages.map(pg => ({ y: pg.y, items: pg.items.map(it => ({ it, x: it._x, y: it._y, rot: it._rot, w: it.w })) })) };
    };
    let best = null;
    for (const rule of ['flat', 'none', 'tall'])
      for (const order of [(p, q) => q.h - p.h, (p, q) => q.w * q.h - p.w * p.h, (p, q) => Math.max(q.w, q.h) - Math.max(p.w, p.h)]) {
        const r = pack(rule, order), used = r.pages.reduce((t, pg) => t + pg.y, 0);
        if (!best || r.pages.length < best.pages.length || (r.pages.length === best.pages.length && used < best.used)) best = Object.assign(r, { used });
      }
    const pages = best.pages.map(pg => ({ items: pg.items.map(e => Object.assign(e.it, { x: e.x, y: e.y, rot: e.rot, w: e.w })) }));

    const f = v => v.toFixed(3);
    let html = '';
    for (const pg of pages) {
      html += `<div class="page sheet">`;
      for (const it of pg.items) {
        const { x, y, w, h } = it.box;
        const mir = it.mirror ? ` transform="translate(${f(2 * x + w)} 0) scale(-1 1)"` : '';
        const svg = it.rot
          ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${f(h)} ${f(w)}" width="${f(h / ppi)}in" height="${f(w / ppi)}in"><g transform="translate(${f(h)} 0) rotate(90) translate(${f(-x)} ${f(-y)})"><g${mir}>${it.body}</g></g></svg>`
          : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${f(x)} ${f(y)} ${f(w)} ${f(h)}" width="${f(w / ppi)}in" height="${f(h / ppi)}in"><g${mir}>${it.body}</g></svg>`;
        html += `<div class="item" style="left:${f(it.x)}in;top:${f(it.y)}in;width:${f(it.w)}in"><span>${it.label}${it.mirror ? ' · mirrored' : ''}</span>${svg}</div>`;
      }
      html += `</div>`;
    }
    setPrintPage(`${f(PW)}in ${f(PH)}in`, M, PH);
    $('#print').innerHTML = html;
    return pages.length;
  }


  // Older versions stored the uploaded photo. Convert those patches to the color map only and delete the photo.
  async function purgeSavedPhotos() {
    let list = [];
    try { list = await DB.all(); } catch (e) { return; }
    for (const rec of list) {
      if (!rec.src && !rec.orig) continue;
      try {
        const st = Object.assign(JSON.parse(JSON.stringify(DEFAULTS)), rec.settings || {});
        let A = rec.A || null;
        if (!A && rec.src) {
          const img = await loadImage(unpack(rec.src));
          const sc = Math.min(1, WORK_MAX / Math.max(img.naturalWidth, img.naturalHeight));
          const cv = document.createElement('canvas');
          cv.width = Math.max(8, Math.round(img.naturalWidth * sc));
          cv.height = Math.max(8, Math.round(img.naturalHeight * sc));
          const ctx = cv.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, cv.width, cv.height);
          A = packA(PatchPipeline.stageA(ctx.getImageData(0, 0, cv.width, cv.height), st.k, st.detail));
        }
        const clean = { ...rec, A };
        delete clean.src; delete clean.orig;
        await DB.put(clean);
      } catch (err) {
        console.error('Could not convert saved patch; deleting its photo anyway', err);
        const clean = { ...rec }; delete clean.src; delete clean.orig;
        try { await DB.put(clean); } catch (e) { /* ignore */ }
      }
    }
  }

  // ---------- boot ----------
  async function boot() {
    try { await DB.open(); } catch (e) { toast('Storage unavailable: patches will not be saved'); }
    await purgeSavedPhotos();
    renderHome();
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }
  boot();
})();
