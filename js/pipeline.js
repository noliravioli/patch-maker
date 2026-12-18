/* Patch Maker image pipeline: photo -> flat color regions -> vector shapes.
   Runs fully on-device. Depends on vendor/d3-array + d3-contour (global d3). */
(function (global) {
  'use strict';

  // ---------- helpers ----------
  function rng(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const LIN = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  function f(t) { return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116; }
  function rgbToLab(r, g, b) {
    const R = LIN[r], G = LIN[g], B = LIN[b];
    const x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
    const y = R * 0.2126 + G * 0.7152 + B * 0.0722;
    const z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
    const fx = f(x), fy = f(y), fz = f(z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }
  function toHex(r, g, b) {
    return '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
  }

  // ---------- 1. edge-preserving smoothing (Kuwahara via integral images) ----------
  function kuwahara(src, w, h, r) {
    if (r <= 0) return new Uint8ClampedArray(src);
    const W = w + 1, n = W * (h + 1);
    const IR = new Float64Array(n), IG = new Float64Array(n), IB = new Float64Array(n),
      IL = new Float64Array(n), IL2 = new Float64Array(n);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        const r0 = src[p], g0 = src[p + 1], b0 = src[p + 2];
        const L = 0.299 * r0 + 0.587 * g0 + 0.114 * b0;
        const i = (y + 1) * W + x + 1, a = y * W + x + 1, b = (y + 1) * W + x, c = y * W + x;
        IR[i] = r0 + IR[a] + IR[b] - IR[c];
        IG[i] = g0 + IG[a] + IG[b] - IG[c];
        IB[i] = b0 + IB[a] + IB[b] - IB[c];
        IL[i] = L + IL[a] + IL[b] - IL[c];
        IL2[i] = L * L + IL2[a] + IL2[b] - IL2[c];
      }
    }
    const box = (I, x0, y0, x1, y1) => I[(y1 + 1) * W + x1 + 1] - I[y0 * W + x1 + 1] - I[(y1 + 1) * W + x0] + I[y0 * W + x0];
    const out = new Uint8ClampedArray(src);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const xa = Math.max(0, x - r), xb = Math.min(w - 1, x + r);
        const ya = Math.max(0, y - r), yb = Math.min(h - 1, y + r);
        const quads = [[xa, ya, x, y], [x, ya, xb, y], [xa, y, x, yb], [x, y, xb, yb]];
        let best = Infinity, bq = null, bc = 1;
        for (const q of quads) {
          const cnt = (q[2] - q[0] + 1) * (q[3] - q[1] + 1);
          const m = box(IL, q[0], q[1], q[2], q[3]) / cnt;
          const v = box(IL2, q[0], q[1], q[2], q[3]) / cnt - m * m;
          if (v < best) { best = v; bq = q; bc = cnt; }
        }
        const p = (y * w + x) * 4;
        out[p] = box(IR, bq[0], bq[1], bq[2], bq[3]) / bc;
        out[p + 1] = box(IG, bq[0], bq[1], bq[2], bq[3]) / bc;
        out[p + 2] = box(IB, bq[0], bq[1], bq[2], bq[3]) / bc;
      }
    }
    return out;
  }

  // ---------- 2. k-means color reduction in Lab ----------
  function quantize(px, w, h, k) {
    const N = w * h;
    const lab = new Float32Array(N * 3);
    const fg = [];
    for (let i = 0; i < N; i++) {
      if (px[i * 4 + 3] < 128) continue;
      const L = rgbToLab(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
      lab[i * 3] = L[0]; lab[i * 3 + 1] = L[1]; lab[i * 3 + 2] = L[2];
      fg.push(i);
    }
    const labels = new Int16Array(N).fill(-1);
    if (!fg.length) return { labels, colors: [] };
    const rand = rng(1234);
    const S = Math.min(fg.length, 16000);
    const sample = new Int32Array(S);
    for (let s = 0; s < S; s++) sample[s] = fg[Math.floor(rand() * fg.length)];
    k = Math.max(1, Math.min(k, S));
    const d2 = (i, c) => {
      const a = lab[i * 3] - c[0], b = lab[i * 3 + 1] - c[1], d = lab[i * 3 + 2] - c[2];
      return a * a + b * b + d * d;
    };
    // k-means++ init
    const centers = [];
    const first = sample[Math.floor(rand() * S)];
    centers.push([lab[first * 3], lab[first * 3 + 1], lab[first * 3 + 2]]);
    const dist = new Float64Array(S).fill(Infinity);
    while (centers.length < k) {
      let sum = 0;
      const c = centers[centers.length - 1];
      for (let s = 0; s < S; s++) { const d = d2(sample[s], c); if (d < dist[s]) dist[s] = d; sum += dist[s]; }
      let t = rand() * sum, pick = sample[S - 1];
      for (let s = 0; s < S; s++) { t -= dist[s]; if (t <= 0) { pick = sample[s]; break; } }
      centers.push([lab[pick * 3], lab[pick * 3 + 1], lab[pick * 3 + 2]]);
    }
    const nearest = i => {
      let bd = Infinity, bi = 0;
      for (let c = 0; c < centers.length; c++) { const d = d2(i, centers[c]); if (d < bd) { bd = d; bi = c; } }
      return bi;
    };
    for (let it = 0; it < 14; it++) {
      const acc = centers.map(() => [0, 0, 0, 0]);
      for (let s = 0; s < S; s++) {
        const i = sample[s], c = nearest(i), a = acc[c];
        a[0] += lab[i * 3]; a[1] += lab[i * 3 + 1]; a[2] += lab[i * 3 + 2]; a[3]++;
      }
      centers.forEach((c, ci) => { const a = acc[ci]; if (a[3]) { c[0] = a[0] / a[3]; c[1] = a[1] / a[3]; c[2] = a[2] / a[3]; } });
    }
    // stable order: dark -> light
    const order = centers.map((c, i) => i).sort((a, b) => centers[a][0] - centers[b][0]);
    const remap = new Int16Array(k); order.forEach((ci, newI) => { remap[ci] = newI; });
    const acc = order.map(() => [0, 0, 0, 0]);
    for (const i of fg) {
      const l = remap[nearest(i)];
      labels[i] = l;
      const a = acc[l]; a[0] += px[i * 4]; a[1] += px[i * 4 + 1]; a[2] += px[i * 4 + 2]; a[3]++;
    }
    const colors = acc.map(a => a[3] ? toHex(a[0] / a[3], a[1] / a[3], a[2] / a[3]) : '#888888');
    return { labels, colors };
  }

  // ---------- 3. cleanup ----------
  function modeFilter(lab, w, h, k) {
    const out = new Int16Array(lab);
    const counts = new Int32Array(k + 1);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        counts.fill(0);
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx; if (xx < 0 || xx >= w) continue;
            const l = lab[yy * w + xx]; counts[l < 0 ? k : l]++;
          }
        }
        const self = lab[y * w + x], si = self < 0 ? k : self;
        let best = si, bc = counts[si];
        for (let c = 0; c <= k; c++) if (counts[c] > bc) { bc = counts[c]; best = c; }
        out[y * w + x] = best === k ? -1 : best;
      }
    }
    return out;
  }

  function components(lab, w, h) {
    const N = w * h, comp = new Int32Array(N).fill(-1), list = [];
    const stack = new Int32Array(N);
    for (let i = 0; i < N; i++) {
      if (comp[i] >= 0) continue;
      const id = list.length, L = lab[i];
      let sp = 0, area = 0, edge = false;
      stack[sp++] = i; comp[i] = id;
      while (sp) {
        const p = stack[--sp]; area++;
        const x = p % w, y = (p - x) / w;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edge = true;
        if (x > 0 && comp[p - 1] < 0 && lab[p - 1] === L) { comp[p - 1] = id; stack[sp++] = p - 1; }
        if (x < w - 1 && comp[p + 1] < 0 && lab[p + 1] === L) { comp[p + 1] = id; stack[sp++] = p + 1; }
        if (y > 0 && comp[p - w] < 0 && lab[p - w] === L) { comp[p - w] = id; stack[sp++] = p - w; }
        if (y < h - 1 && comp[p + w] < 0 && lab[p + w] === L) { comp[p + w] = id; stack[sp++] = p + w; }
      }
      list.push({ id, label: L, area, edge });
    }
    return { comp, list };
  }

  function mergeSmall(lab, w, h, minArea) {
    for (let pass = 0; pass < 5; pass++) {
      const { comp, list } = components(lab, w, h);
      const small = new Uint8Array(list.length);
      let any = false;
      for (const c of list) if (c.area < minArea && !(c.label < 0 && c.edge)) { small[c.id] = 1; any = true; }
      if (!any) break;
      const votes = new Map();
      const N = w * h;
      for (let p = 0; p < N; p++) {
        const c = comp[p]; if (!small[c]) continue;
        const x = p % w;
        const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w];
        for (const q of nb) {
          if (q < 0 || q >= N || comp[q] === c) continue;
          let m = votes.get(c); if (!m) votes.set(c, m = new Map());
          const L = lab[q]; m.set(L, (m.get(L) || 0) + 1);
        }
      }
      const newLabel = new Map();
      votes.forEach((m, c) => {
        let best = null, bc = -1;
        m.forEach((cnt, L) => { const score = cnt * (L >= 0 ? 1.0001 : 1); if (score > bc) { bc = score; best = L; } });
        newLabel.set(c, best);
      });
      for (let p = 0; p < N; p++) { const c = comp[p]; if (small[c] && newLabel.has(c)) lab[p] = newLabel.get(c); }
    }
    return lab;
  }

  // ---------- 4. masks & vectorizing ----------
  function dilate(mask, w, h, r) {
    let a = new Uint8Array(mask), b = new Uint8Array(mask.length);
    for (let it = 0; it < r; it++) {
      const square = it % 2 === 1;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const p = y * w + x;
          let v = a[p];
          if (!v) {
            v = (x > 0 && a[p - 1]) || (x < w - 1 && a[p + 1]) || (y > 0 && a[p - w]) || (y < h - 1 && a[p + w]) ? 1 : 0;
            if (!v && square) {
              v = (x > 0 && y > 0 && a[p - w - 1]) || (x < w - 1 && y > 0 && a[p - w + 1]) ||
                (x > 0 && y < h - 1 && a[p + w - 1]) || (x < w - 1 && y < h - 1 && a[p + w + 1]) ? 1 : 0;
            }
          }
          b[p] = v;
        }
      }
      const t = a; a = b; b = t;
    }
    return a;
  }

  function blur3(v, W, H) {
    const t = new Float64Array(v.length);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x;
      t[p] = (v[p] + (x > 0 ? v[p - 1] : v[p]) + (x < W - 1 ? v[p + 1] : v[p])) / 3;
    }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x;
      v[p] = (t[p] + (y > 0 ? t[p - W] : t[p]) + (y < H - 1 ? t[p + W] : t[p])) / 3;
    }
    return v;
  }

  function rdp(pts, eps) {
    if (pts.length < 4) return pts;
    const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
    const st = [[0, pts.length - 1]];
    while (st.length) {
      const [a, b] = st.pop();
      const [ax, ay] = pts[a], [bx, by] = pts[b];
      const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1e-9;
      let md = 0, mi = -1;
      for (let i = a + 1; i < b; i++) {
        const d = Math.abs(dy * pts[i][0] - dx * pts[i][1] + bx * ay - by * ax) / len;
        if (d > md) { md = d; mi = i; }
      }
      if (md > eps && mi > 0) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
    }
    return pts.filter((_, i) => keep[i]);
  }

  function chaikin(pts, iters) {
    for (let k = 0; k < iters; k++) {
      const out = [], n = pts.length;
      for (let i = 0; i < n; i++) {
        const p = pts[i], q = pts[(i + 1) % n];
        out.push([0.75 * p[0] + 0.25 * q[0], 0.75 * p[1] + 0.25 * q[1]]);
        out.push([0.25 * p[0] + 0.75 * q[0], 0.25 * p[1] + 0.75 * q[1]]);
      }
      pts = out;
    }
    return pts;
  }

  // mask -> SVG path "d" (evenodd), smoothed
  function maskToPath(mask, w, h, opts) {
    opts = opts || {};
    const W = w + 2, H = h + 2;
    const v = new Float64Array(W * H);
    let any = false;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) { v[(y + 1) * W + x + 1] = 1; any = true; }
    if (!any) return '';
    for (let i = 0; i < (opts.blur ?? 1); i++) blur3(v, W, H);
    const geo = global.d3.contours().size([W, H]).thresholds([0.5])(v)[0];
    const minRing = opts.minRing ?? 6;
    let d = '';
    for (const poly of geo.coordinates) {
      for (const ring of poly) {
        let pts = ring.slice(0, -1).map(([x, y]) => [x - 1, y - 1]);
        if (pts.length < 3) continue;
        // drop tiny rings
        let area = 0;
        for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; area += p[0] * q[1] - q[0] * p[1]; }
        if (Math.abs(area / 2) < minRing) continue;
        pts = rdp(pts, opts.eps ?? 0.7);
        if (pts.length < 3) continue;
        pts = chaikin(pts, opts.smooth ?? 2);
        d += 'M' + pts.map(p => p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('L') + 'Z';
      }
    }
    return d;
  }

  // distance-to-edge per component, returns best label point per component
  function labelPoints(comp, list, w, h) {
    const N = w * h, D = new Float32Array(N);
    const INF = 1e9;
    for (let p = 0; p < N; p++) {
      const x = p % w, y = (p - x) / w, c = comp[p];
      const edge = x === 0 || y === 0 || x === w - 1 || y === h - 1 ||
        comp[p - 1] !== c || comp[p + 1] !== c || comp[p - w] !== c || comp[p + w] !== c;
      D[p] = edge ? 0 : INF;
    }
    const S = 1.4142;
    for (let y = 1; y < h; y++) for (let x = 1; x < w - 1; x++) {
      const p = y * w + x;
      D[p] = Math.min(D[p], D[p - 1] + 1, D[p - w] + 1, D[p - w - 1] + S, D[p - w + 1] + S);
    }
    for (let y = h - 2; y >= 0; y--) for (let x = w - 2; x > 0; x--) {
      const p = y * w + x;
      D[p] = Math.min(D[p], D[p + 1] + 1, D[p + w] + 1, D[p + w + 1] + S, D[p + w - 1] + S);
    }
    const best = list.map(() => ({ d: -1, x: 0, y: 0 }));
    for (let p = 0; p < N; p++) {
      const b = best[comp[p]];
      if (D[p] > b.d) { b.d = D[p]; b.x = p % w; b.y = (p - b.x) / w; }
    }
    return best;
  }

  // ---------- public API ----------
  const DETAIL = {
    1: { r: 5, min: 0.008 }, 2: { r: 4, min: 0.004 }, 3: { r: 3, min: 0.002 },
    4: { r: 2, min: 0.001 }, 5: { r: 1, min: 0.0004 }
  };

  // Stage A (slow): smoothing + color clustering. Cache by (k, detail).
  function stageA(imageData, k, detail) {
    const { width: w, height: h, data } = imageData;
    const cfg = DETAIL[detail] || DETAIL[3];
    let px = kuwahara(data, w, h, cfg.r);
    if (cfg.r >= 3) px = kuwahara(px, w, h, Math.max(1, cfg.r - 1));
    const q = quantize(px, w, h, k);
    return { w, h, k: q.colors.length, labels: q.labels, baseColors: q.colors };
  }

  // Stage B (fast): merges, cleanup, erasing, layers + geometry
  function stageB(A, settings) {
    const { w, h, k } = A;
    const cfg = DETAIL[settings.detail] || DETAIL[3];
    let lab = new Int16Array(A.labels);
    // user merges
    const target = Array.from({ length: k }, (_, i) => i);
    const find = i => { while (target[i] !== i) i = target[i]; return i; };
    for (const [a, b] of settings.merges || []) if (a < k && b < k) target[find(a)] = find(b);
    for (let i = 0; i < lab.length; i++) if (lab[i] >= 0) lab[i] = find(lab[i]);
    lab = modeFilter(lab, w, h, k);
    lab = modeFilter(lab, w, h, k);
    let fgCount = 0; for (let i = 0; i < lab.length; i++) if (lab[i] >= 0) fgCount++;
    const minArea = Math.max(6, Math.round(fgCount * cfg.min));
    mergeSmall(lab, w, h, minArea);
    // user erasing: tap points -> remove that connected piece
    for (const pt of settings.erased || []) {
      const x = Math.round(pt[0] * (w - 1)), y = Math.round(pt[1] * (h - 1));
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      const { comp } = components(lab, w, h);
      const c = comp[y * w + x];
      if (lab[y * w + x] < 0) continue;
      for (let i = 0; i < lab.length; i++) if (comp[i] === c) lab[i] = -1;
    }
    if ((settings.erased || []).length) mergeSmall(lab, w, h, minArea);

    const { comp, list } = components(lab, w, h);
    // layers ordered by area (largest = bottom)
    const areas = new Map();
    for (const c of list) if (c.label >= 0) areas.set(c.label, (areas.get(c.label) || 0) + c.area);
    const order = [...areas.keys()].sort((a, b) => areas.get(b) - areas.get(a));
    const total = [...areas.values()].reduce((a, b) => a + b, 0) || 1;

    const sil = new Uint8Array(w * h);
    let minx = w, miny = h, maxx = -1, maxy = -1;
    for (let i = 0; i < lab.length; i++) if (lab[i] >= 0) {
      sil[i] = 1; const x = i % w, y = (i - x) / w;
      if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
    }
    const masks = order.map(L => { const m = new Uint8Array(w * h); for (let i = 0; i < lab.length; i++) if (lab[i] === L) m[i] = 1; return m; });
    const layers = order.map((L, idx) => ({
      label: L, index: idx, area: areas.get(L) / total,
      path: maskToPath(masks[idx], w, h, { blur: 1 })
    }));
    const pts = labelPoints(comp, list, w, h);
    const numbers = [];
    for (const c of list) {
      if (c.label < 0) continue;
      const p = pts[c.id];
      if (p.d < 3) continue;
      numbers.push({ layer: order.indexOf(c.label), x: p.x + 0.5, y: p.y + 0.5, r: p.d });
    }
    return {
      w, h, lab, comp, layers, masks, numbers, sil,
      silPath: maskToPath(sil, w, h, { blur: 2 }),
      bbox: maxx < 0 ? { x: 0, y: 0, w, h } : { x: minx, y: miny, w: maxx - minx + 1, h: maxy - miny + 1 }
    };
  }

  // Appliqué cutting templates. allowPx: tuck-under allowance in grid px.
  function templates(B, allowPx) {
    const { w, h, masks, sil } = B;
    const n = masks.length;
    const upper = new Uint8Array(w * h);
    const out = new Array(n);
    for (let i = n - 1; i >= 0; i--) {
      const dil = dilate(masks[i], w, h, allowPx);
      const t = new Uint8Array(w * h);
      for (let p = 0; p < t.length; p++) t[p] = masks[i][p] || (dil[p] && upper[p]) ? 1 : 0;
      out[i] = maskToPath(t, w, h, { blur: 1 });
      for (let p = 0; p < t.length; p++) if (masks[i][p]) upper[p] = 1;
    }
    const backing = maskToPath(dilate(sil, w, h, Math.max(2, allowPx * 2)), w, h, { blur: 2 });
    return { pieces: out, backing };
  }

  global.PatchPipeline = { stageA, stageB, templates };
})(typeof self !== 'undefined' ? self : this);
