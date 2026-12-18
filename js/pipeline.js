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

  // keep(label, into, area, s): optional veto that lets a small but important piece live.
  // sal (0..255 per pixel, optional): important pieces (eyes, a nose, a logo) may be smaller.
  function compSal(comp, n, sal) {
    const sum = new Float64Array(n), cnt = new Float64Array(n);
    for (let p = 0; p < comp.length; p++) { sum[comp[p]] += sal[p]; cnt[comp[p]]++; }
    return Array.from(sum, (v, i) => v / (cnt[i] || 1) / 255);
  }
  function mergeSmall(lab, w, h, minArea, keep, sal, only) {
    for (let pass = 0; pass < (only ? 1 : 5); pass++) {
      const { comp, list } = components(lab, w, h);
      const cs = sal ? compSal(comp, list.length, sal) : null;
      const small = new Uint8Array(list.length);
      let any = false;
      for (const c of list) {
        const lim = cs ? minArea * (1 - 0.85 * cs[c.id]) : minArea;
        if ((only ? only.has(c.id) : c.area < lim) && !(c.label < 0 && c.edge)) { small[c.id] = 1; any = true; }
      }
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
        const info = list[c];
        if (keep && info.label >= 0 && best !== null && keep(info.label, best, info.area, cs ? cs[c] : 0)) return;
        newLabel.set(c, best);
      });
      for (let p = 0; p < N; p++) { const c = comp[p]; if (small[c] && newLabel.has(c)) lab[p] = newLabel.get(c); }
    }
    return lab;
  }

  // ---------- 3a. what matters: a saliency map ----------
  // Where would a person look? Spots that differ from their surroundings at a small
  // scale (eyes, nose, mouth, a badge) or from the whole picture (the subject), weighted
  // toward the subject: the cut-out object if the background was removed, else the
  // centre. Based on centre-surround / frequency-tuned saliency (Itti 1998, Achanta 2009).
  // Returns 0..255 per pixel.
  function saliency(lab, fg, w, h) {
    const N = w * h, ch = [0, 1, 2].map(c => { const v = new Float32Array(N); for (let i = 0; i < N; i++) v[i] = lab[i * 3 + c]; return v; });
    const fine = ch.map(v => gauss(new Float32Array(v), w, h, 1.5));
    const coarse = ch.map(v => gauss(new Float32Array(v), w, h, Math.max(6, 0.03 * Math.max(w, h))));
    const m = [0, 0, 0]; let n = 0, cut = false;
    for (let i = 0; i < N; i++) { if (!fg[i]) { cut = true; continue; } n++; for (let c = 0; c < 3; c++) m[c] += ch[c][i]; }
    for (let c = 0; c < 3; c++) m[c] /= n || 1;
    const raw = new Float32Array(N);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x; if (!fg[i]) continue;
      const loc = Math.hypot(fine[0][i] - coarse[0][i], fine[1][i] - coarse[1][i], fine[2][i] - coarse[2][i]);
      const glob = Math.hypot(fine[0][i] - m[0], fine[1][i] - m[1], fine[2][i] - m[2]);
      const cx = (x / w - 0.5) / 0.35, cy = (y / h - 0.5) / 0.35;
      const prior = cut ? 1 : 0.35 + 0.65 * Math.exp(-(cx * cx + cy * cy) / 2);
      raw[i] = (loc * 0.65 + glob * 0.35) * prior;
    }
    gauss(raw, w, h, 2); // whole features, not single pixels
    const sorted = Float32Array.from(raw).sort(), top = sorted[Math.floor(N * 0.99)] || 1;
    const out = new Uint8Array(N);
    for (let i = 0; i < N; i++) out[i] = Math.min(255, Math.round(raw[i] / top * 255));
    return out;
  }

  // ---------- 3b. object-first segmentation ----------
  // Shapes first, colours second: (a) SLIC superpixels, (b) merge neighbours across weak
  // edges (shading, glare, texture) while keeping strong edges (object outlines), then
  // (c) give each whole region one colour and cluster those into the palette.
  // Ideas from SLIC (Achanta et al. 2012), region-adjacency-graph merging (as in
  // scikit-image's merge_hierarchical) and "Efficient Color Quantization Using
  // Superpixels" (Sensors 2022). Written from scratch for this app.
  const WL = 0.5; // lightness counts half as much as hue: lighting changes L far more than colour

  function labImage(px, N) {
    const lab = new Float32Array(N * 3), fg = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      if (px[i * 4 + 3] < 128) continue;
      fg[i] = 1;
      const L = rgbToLab(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
      lab[i * 3] = L[0]; lab[i * 3 + 1] = L[1]; lab[i * 3 + 2] = L[2];
    }
    return { lab, fg };
  }
  const dLab = (l1, a1, b1, l2, a2, b2) => Math.sqrt((WL * (l1 - l2)) ** 2 + (a1 - a2) ** 2 + (b1 - b2) ** 2);

  function slic(lab, fg, w, h, nSP) {
    const N = w * h;
    let fgN = 0; for (let i = 0; i < N; i++) fgN += fg[i];
    const S = Math.max(4, Math.round(Math.sqrt(fgN / nSP)));
    const C = []; // [L,a,b,x,y]
    for (let y = S >> 1; y < h; y += S) for (let x = S >> 1; x < w; x += S) {
      const p = y * w + x; if (!fg[p]) continue;
      C.push([lab[p * 3], lab[p * 3 + 1], lab[p * 3 + 2], x, y]);
    }
    const label = new Int32Array(N).fill(-1), dist = new Float32Array(N);
    const m = 10, inv = (m / S) ** 2;
    for (let it = 0; it < 8; it++) {
      dist.fill(Infinity);
      for (let c = 0; c < C.length; c++) {
        const [cl, ca, cb, cx, cy] = C[c];
        const x0 = Math.max(0, Math.floor(cx - S)), x1 = Math.min(w - 1, Math.ceil(cx + S));
        const y0 = Math.max(0, Math.floor(cy - S)), y1 = Math.min(h - 1, Math.ceil(cy + S));
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const p = y * w + x; if (!fg[p]) continue;
          const dl = lab[p * 3] - cl, da = lab[p * 3 + 1] - ca, db = lab[p * 3 + 2] - cb;
          const d = dl * dl + da * da + db * db + ((x - cx) ** 2 + (y - cy) ** 2) * inv;
          if (d < dist[p]) { dist[p] = d; label[p] = c; }
        }
      }
      const acc = C.map(() => [0, 0, 0, 0, 0, 0]);
      for (let p = 0; p < N; p++) {
        const c = label[p]; if (c < 0) continue;
        const a = acc[c]; a[0] += lab[p * 3]; a[1] += lab[p * 3 + 1]; a[2] += lab[p * 3 + 2]; a[3] += p % w; a[4] += (p / w) | 0; a[5]++;
      }
      acc.forEach((a, c) => { if (a[5]) C[c] = [a[0] / a[5], a[1] / a[5], a[2] / a[5], a[3] / a[5], a[4] / a[5]]; });
    }
    for (let p = 0; p < N; p++) if (fg[p] && label[p] < 0) label[p] = 0;
    return { label, S };
  }

  // connected pieces of the superpixel map, tiny pieces folded into a neighbour
  function regionsFrom(label, w, h, minPx) {
    const { comp, list } = components(label, w, h);
    const N = w * h, out = new Int32Array(N).fill(-1);
    const keep = new Int32Array(list.length).fill(-1);
    let n = 0;
    for (const c of list) if (c.label >= 0 && c.area >= minPx) keep[c.id] = n++;
    for (let p = 0; p < N; p++) if (label[p] >= 0) out[p] = keep[comp[p]];
    // fold orphans by repeated neighbour fill
    for (let pass = 0, left = 1; left && pass < 64; pass++) {
      left = 0;
      for (let p = 0; p < N; p++) {
        if (label[p] < 0 || out[p] >= 0) continue;
        const x = p % w;
        const q = (x > 0 && out[p - 1] >= 0) ? p - 1 : (x < w - 1 && out[p + 1] >= 0) ? p + 1 :
          (p >= w && out[p - w] >= 0) ? p - w : (p + w < N && out[p + w] >= 0) ? p + w : -1;
        if (q >= 0) out[p] = out[q]; else left++;
      }
    }
    for (let p = 0; p < N; p++) if (label[p] >= 0 && out[p] < 0) out[p] = n === 0 ? (n = 1, 0) : 0;
    return { reg: out, n };
  }

  // tiny binary heap of [cost, a, b, verA, verB]
  function Heap() { this.a = []; }
  Heap.prototype.push = function (v) {
    const a = this.a; a.push(v); let i = a.length - 1;
    while (i) { const j = (i - 1) >> 1; if (a[j][0] <= a[i][0]) break; [a[i], a[j]] = [a[j], a[i]]; i = j; }
  };
  Heap.prototype.pop = function () {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last; let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1; let s = i;
        if (l < a.length && a[l][0] < a[s][0]) s = l;
        if (r < a.length && a[r][0] < a[s][0]) s = r;
        if (s === i) break; [a[i], a[s]] = [a[s], a[i]]; i = s;
      }
    }
    return top;
  };

  // Merge neighbouring regions, cheapest first. Cost is high only where the colours
  // differ AND the border between them is a sharp edge, so soft shading gradients and
  // glare fold into the object they sit on while real outlines survive.
  function mergeRegions(reg, n, lab, w, h, target, minArea, cut, sal, rpart) {
    const N = w * h;
    const R = Array.from({ length: n }, () => ({ s: [0, 0, 0], n: 0, sal: 0, adj: new Map(), v: 0, alive: true }));
    for (let p = 0; p < N; p++) {
      const r = reg[p]; if (r < 0) continue;
      const o = R[r]; o.s[0] += lab[p * 3]; o.s[1] += lab[p * 3 + 1]; o.s[2] += lab[p * 3 + 2]; o.n++;
      if (sal) o.sal += sal[p] / 255;
    }
    const imp = A => (sal ? A.sal / A.n : 0); // 0..1, how much people would look at it
    // edge strength across each border, measured over a 4px span so blurry edges still count
    const span = (p, q) => dLab(lab[p * 3], lab[p * 3 + 1], lab[p * 3 + 2], lab[q * 3], lab[q * 3 + 1], lab[q * 3 + 2]);
    const addEdge = (a, b, g) => {
      let e = R[a].adj.get(b);
      if (!e) { e = { g: 0, c: 0 }; R[a].adj.set(b, e); R[b].adj.set(a, e); }
      e.g += g; e.c++;
    };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x, a = reg[p]; if (a < 0) continue;
      if (x < w - 1) { const b = reg[p + 1]; if (b >= 0 && b !== a) addEdge(a, b, span(Math.max(y * w, p - 1), Math.min(y * w + w - 1, p + 2))); }
      if (y < h - 1) { const b = reg[p + w]; if (b >= 0 && b !== a) addEdge(a, b, span(p >= w ? p - w : p, p + 2 * w < N ? p + 2 * w : p + w)); }
    }
    const cost = (a, b) => {
      const A = R[a], B = R[b], e = A.adj.get(b);
      const d = dLab(A.s[0] / A.n, A.s[1] / A.n, A.s[2] / A.n, B.s[0] / B.n, B.s[1] / B.n, B.s[2] / B.n);
      const g = e.g / e.c;
      const S = A.n < B.n ? A : B, s = imp(S);
      const small = Math.min(1, Math.sqrt(S.n / (minArea * (1 - 0.85 * s)))); // crumbs merge first, not eyes
      const keep = 1 + 3 * s * s; // important spots resist being swallowed
      // lighting changes lightness, rarely hue: a real hue change (grass vs dirt) is kept
      const dab = Math.hypot(A.s[1] / A.n - B.s[1] / B.n, A.s[2] / A.n - B.s[2] / B.n);
      const hue = 1 + Math.max(0, dab - 12) / 6;
      // AI parts: merging across two different parts the model found is much costlier
      const split = rpart && rpart[a] >= 0 && rpart[b] >= 0 && rpart[a] !== rpart[b] ? 6 : 1;
      return (d + 1) * Math.pow(g + 1, 1.5) * hue * small * keep * split; // edge sharpness weighs most
    };
    const heap = new Heap();
    for (let a = 0; a < n; a++) R[a].adj.forEach((_, b) => { if (a < b) heap.push([cost(a, b), a, b, 0, 0]); });
    const parent = Int32Array.from({ length: n }, (_, i) => i);
    // count only full-size regions toward the target: small kept details (eyes, a nose)
    // must not use up the budget and force big areas (forest, field) to merge instead
    let alive = 0; for (const o of R) if (o.n >= minArea) alive++;
    while (heap.a.length) {
      const [c, a, b, va, vb] = heap.pop();
      const A = R[a], B = R[b];
      if (!A.alive || !B.alive || A.v !== va || B.v !== vb) continue;
      const mn = Math.min(A.n, B.n);
      // stop once only real outlines remain; a small piece with a very sharp outline
      // (a pin, a button, a logo) counts as important and is kept too
      const ms = A.n < B.n ? imp(A) : imp(B), lim = minArea * (1 - 0.85 * ms);
      if (alive <= target && c > cut && (mn >= lim || (c > cut * 6 && mn >= lim / 3))) break;
      // fold b into a
      alive -= (A.n >= minArea) + (B.n >= minArea);
      A.s[0] += B.s[0]; A.s[1] += B.s[1]; A.s[2] += B.s[2]; A.n += B.n; A.sal += B.sal;
      alive += A.n >= minArea;
      B.alive = false; parent[b] = a;
      A.adj.delete(b);
      B.adj.forEach((e, t) => {
        if (t === a) return;
        const T = R[t]; T.adj.delete(b);
        const ex = A.adj.get(t);
        if (ex) { ex.g += e.g; ex.c += e.c; } else { A.adj.set(t, e); T.adj.set(a, e); }
      });
      A.v++;
      A.adj.forEach((_, t) => heap.push([cost(a, t), a, t, A.v, R[t].v]));
    }
    const find = i => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
    const out = new Int32Array(N).fill(-1);
    for (let p = 0; p < N; p++) if (reg[p] >= 0) out[p] = find(reg[p]);
    return out;
  }

  // One colour per region: trimmed mean that skips the darkest shadows and brightest glare.
  function regionColors(reg, px, lab, N, sal) {
    const byR = new Map();
    for (let p = 0; p < N; p++) { const r = reg[p]; if (r < 0) continue; let a = byR.get(r); if (!a) byR.set(r, a = []); a.push(p); }
    const out = [];
    byR.forEach((ps, r) => {
      const Ls = ps.map(p => lab[p * 3]).sort((a, b) => a - b);
      const lo = Ls[Math.floor(Ls.length * 0.15)], hi = Ls[Math.min(Ls.length - 1, Math.floor(Ls.length * 0.85))];
      const s = [0, 0, 0]; let c = 0;
      for (const p of ps) { const L = lab[p * 3]; if (L < lo || L > hi) continue; s[0] += px[p * 4]; s[1] += px[p * 4 + 1]; s[2] += px[p * 4 + 2]; c++; }
      if (!c) for (const p of ps) { s[0] += px[p * 4]; s[1] += px[p * 4 + 1]; s[2] += px[p * 4 + 2]; c++; }
      const rgb = [s[0] / c, s[1] / c, s[2] / c];
      // palette weight: what people look at (a face, a tongue) earns its own fabric colour
      // ahead of a big but dull stretch of background
      let sm = 0; if (sal) { for (const p of ps) sm += sal[p]; sm /= ps.length * 255; }
      out.push({ r, n: ps.length, wt: ps.length * (sal ? 0.5 + 3 * sm * sm : 1), rgb, lab: rgbToLab(Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2])) });
    });
    return out;
  }

  // area-weighted k-means over region colours -> palette (dark -> light)
  function paletteFromRegions(regs, k) {
    k = Math.max(1, Math.min(k, regs.length));
    const rand = rng(1234);
    // full Lab here: lighting was already forgiven when regions were merged, so the
    // palette should match what the eye sees (dark navy and light blue are different fabrics)
    const d2 = (x, c) => (x[0] - c[0]) ** 2 + (x[1] - c[1]) ** 2 + (x[2] - c[2]) ** 2;
    const centers = [regs.reduce((a, b) => (b.wt > a.wt ? b : a)).lab.slice()];
    while (centers.length < k) {
      const ds = regs.map(g => Math.min(...centers.map(c => d2(g.lab, c))) * g.wt);
      let t = rand() * ds.reduce((a, b) => a + b, 0), pick = regs[regs.length - 1];
      for (let i = 0; i < regs.length; i++) { t -= ds[i]; if (t <= 0) { pick = regs[i]; break; } }
      centers.push(pick.lab.slice());
    }
    const nearest = x => { let bd = Infinity, bi = 0; centers.forEach((c, i) => { const d = d2(x, c); if (d < bd) { bd = d; bi = i; } }); return bi; };
    for (let it = 0; it < 20; it++) {
      const acc = centers.map(() => [0, 0, 0, 0]);
      for (const g of regs) { const a = acc[nearest(g.lab)]; a[0] += g.lab[0] * g.wt; a[1] += g.lab[1] * g.wt; a[2] += g.lab[2] * g.wt; a[3] += g.wt; }
      acc.forEach((a, i) => { if (a[3]) centers[i] = [a[0] / a[3], a[1] / a[3], a[2] / a[3]]; });
    }
    // Lighting liberty: palette colours this close are the same material in light vs shade
    // (glare on a dial, a shadowed strap), so fold them together.
    const SAME = 6, wt = centers.map(() => 0);
    regs.forEach(g => { wt[nearest(g.lab)] += g.wt; });
    for (;;) {
      let bi = -1, bj = -1, bd = SAME * SAME;
      for (let i = 0; i < centers.length; i++) for (let j = i + 1; j < centers.length; j++) {
        const d = d2(centers[i], centers[j]); if (d < bd) { bd = d; bi = i; bj = j; }
      }
      if (bi < 0) break;
      const t = wt[bi] + wt[bj] || 1;
      centers[bi] = centers[bi].map((v, c) => (v * wt[bi] + centers[bj][c] * wt[bj]) / t);
      wt[bi] = t; centers.splice(bj, 1); wt.splice(bj, 1);
    }
    // a small piece in a colour nothing else has (a gold pin, a red logo) gets its own
    // colour instead of being painted like its big neighbour (at most 3 extra)
    // (the most noticeable one first: far off in colour AND something people look at)
    for (let extra = 0; extra < 3; extra++) {
      let far = null, fs = 0;
      for (const g of regs) {
        const d = d2(g.lab, centers[nearest(g.lab)]); if (d < 18 * 18) continue;
        const sc = Math.sqrt(d) * Math.sqrt(g.wt); if (sc > fs) { fs = sc; far = g; }
      }
      if (!far) break;
      centers.push(far.lab.slice());
    }
    const assign = regs.map(g => nearest(g.lab));
    const used = [...new Set(assign)].sort((a, b) => centers[a][0] - centers[b][0]);
    const remap = new Map(used.map((c, i) => [c, i]));
    // Each fabric colour is a real colour from the photo: the region colour that best
    // represents its group (area-weighted medoid). Averaging mixes hues into mud.
    const groups = used.map(() => []);
    regs.forEach((g, i) => groups[remap.get(assign[i])].push(g));
    const colors = groups.map(gs => {
      let best = gs[0], bs = Infinity;
      for (const a of gs) {
        let sum = 0;
        for (const b of gs) sum += b.wt * Math.sqrt(d2(a.lab, b.lab));
        if (sum < bs) { bs = sum; best = a; }
      }
      return toHex(best.rgb[0], best.rgb[1], best.rgb[2]);
    });
    return { regionTo: new Map(regs.map((g, i) => [g.r, remap.get(assign[i])])), colors };
  }

  function segment(px, w, h, k, cfg, parts) {
    const N = w * h, { lab, fg } = labImage(px, N);
    const labels = new Int16Array(N).fill(-1);
    let fgN = 0; for (let i = 0; i < N; i++) fgN += fg[i];
    if (!fgN) return { labels, colors: [], sal: new Uint8Array(N) };
    const sal = saliency(lab, fg, w, h);
    const sp = slic(lab, fg, w, h, cfg.sp);
    const { reg, n } = regionsFrom(sp.label, w, h, Math.max(4, (sp.S * sp.S) >> 3));
    const minArea = Math.max(8, fgN * cfg.min);
    // each superpixel region belongs to the AI part most of it lies in (if any)
    let rpart = null;
    if (parts) {
      const votes = Array.from({ length: n }, () => new Map());
      for (let p = 0; p < N; p++) if (reg[p] >= 0) { const m = votes[reg[p]]; m.set(parts[p], (m.get(parts[p]) || 0) + 1); }
      rpart = votes.map(m => { let b = -1, bc = 0; m.forEach((c, l) => { if (c > bc) { bc = c; b = l; } }); return b; });
    }
    const merged = mergeRegions(reg, n, lab, w, h, Math.max(k + 2, cfg.objects), minArea, cfg.cut, sal, rpart);
    const { regionTo, colors } = paletteFromRegions(regionColors(merged, px, lab, N, sal), k);
    for (let p = 0; p < N; p++) if (merged[p] >= 0) labels[p] = regionTo.get(merged[p]);
    return { labels, colors, sal };
  }

  // ---------- 3c. text & fine detail ----------
  // Lettering, logos, numerals and hour markers are small but high-contrast, and the
  // smoothing + region merging above would wipe them out. Find them on the raw photo
  // with a local (adaptive) threshold, the same idea OCR uses to binarize text
  // (Sauvola / Niblack), keep only small stroke-sized pieces that stand out from the
  // region they sit on, and give each piece its own colour.
  function detectText(data, w, h, labels, colors) {
    const N = w * h, L = new Float32Array(N);
    let fgN = 0;
    for (let i = 0; i < N; i++) {
      if (data[i * 4 + 3] < 128) continue;
      fgN++; L[i] = rgbToLab(data[i * 4], data[i * 4 + 1], data[i * 4 + 2])[0];
    }
    const text = new Int16Array(N).fill(-1);
    if (!fgN) return { text, colors };
    const mean = gauss(new Float32Array(L), w, h, Math.max(3, Math.min(w, h) * 0.012));
    const Ls = gauss(new Float32Array(L), w, h, 1.2); // sensor noise out, fur/grass texture stays
    const HI = 16, LO = 8, maxArea = fgN * 0.015, minPx = Math.max(8, fgN * 0.00008);
    const palLab = colors.map(hexToLab), out = colors.slice(), extra = [];
    const seen = new Uint8Array(N), stack = new Int32Array(N), cands = [];
    for (const sign of [1, -1]) {
      const strong = i => data[i * 4 + 3] >= 128 && sign * (L[i] - mean[i]) > HI;
      const weak = i => data[i * 4 + 3] >= 128 && sign * (L[i] - mean[i]) > LO;
      seen.fill(0);
      for (let s = 0; s < N; s++) {
        if (seen[s] || !strong(s)) continue;
        // grow from a strong pixel through weak ones (hysteresis keeps whole strokes)
        let sp = 0; const px = []; stack[sp++] = s; seen[s] = 1;
        while (sp) {
          const p = stack[--sp]; px.push(p);
          const x = p % w, y = (p - x) / w;
          if (x > 0 && !seen[p - 1] && weak(p - 1)) { seen[p - 1] = 1; stack[sp++] = p - 1; }
          if (x < w - 1 && !seen[p + 1] && weak(p + 1)) { seen[p + 1] = 1; stack[sp++] = p + 1; }
          if (y > 0 && !seen[p - w] && weak(p - w)) { seen[p - w] = 1; stack[sp++] = p - w; }
          if (y < h - 1 && !seen[p + w] && weak(p + w)) { seen[p + w] = 1; stack[sp++] = p + w; }
        }
        if (px.length < minPx || px.length > maxArea) continue;
        // its colour, from the strongest pixels
        const c = [0, 0, 0]; let n = 0;
        for (const p of px) if (strong(p)) { c[0] += data[p * 4]; c[1] += data[p * 4 + 1]; c[2] += data[p * 4 + 2]; n++; }
        const rgb = c.map(v => v / n), cl = rgbToLab(Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2]));
        // what it sits on = the regions just outside it (segmentation may have half-caught
        // the letter itself, so its own pixels can't be trusted for this)
        const own = new Set(px), votes = new Map();
        const ring = [], ringL = [];
        for (const p of px) {
          const x = p % w, y = (p - x) / w;
          for (const [dx, dy] of [[4, 0], [-4, 0], [0, 4], [0, -4]]) {
            const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
            const q = yy * w + xx; if (own.has(q) || weak(q)) continue;
            const l = labels[q]; if (l < 0) continue;
            ring.push(l); ringL.push(Ls[q]); votes.set(l, (votes.get(l) || 0) + 1);
          }
        }
        let under = -1, uc = 0; votes.forEach((v, l) => { if (v > uc) { uc = v; under = l; } });
        if (under < 0) continue;
        const ul = palLab[under];
        // must differ from what it sits on, else it's just the dark side of an outline
        if (Math.hypot(cl[0] - ul[0], cl[1] - ul[1], cl[2] - ul[2]) < 18) continue;
        // ...or the bright/dark rim of a neighbouring region (e.g. the edge of a watch case)
        let near = 0;
        for (const l of ring) {
          if (l === under) continue;
          const q = palLab[l]; if (Math.hypot(cl[0] - q[0], cl[1] - q[1], cl[2] - q[2]) < 18) near++;
        }
        if (near > ring.length * 0.4) continue;
        // text is printed on something flat; specks in fur, grass or foliage sit on texture
        // (robust spread: median absolute deviation, so a neighbouring letter doesn't count)
        const sortedL = ringL.slice().sort((a, b) => a - b), med = sortedL[sortedL.length >> 1] || 0;
        const dev = ringL.map(v => Math.abs(v - med)).sort((a, b) => a - b);
        const spread = 1.48 * (dev[dev.length >> 1] || 0);
        if (spread > 15) continue;
        let x0 = w, x1 = 0, y0 = h, y1 = 0;
        for (const p of px) { const x = p % w, y = (p - x) / w; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        const size = Math.max(x1 - x0, y1 - y0) + 1;
        // Stroke width (the idea behind the Stroke Width Transform text detector): letters
        // are drawn with thin, even strokes; specks of fur, gravel or leaves are blobs.
        const bw = x1 - x0 + 3, bh = y1 - y0 + 3, D = new Float32Array(bw * bh);
        for (const p of px) { const x = p % w, y = (p - x) / w; D[(y - y0 + 1) * bw + x - x0 + 1] = 1e6; }
        for (let y = 1; y < bh - 1; y++) for (let x = 1; x < bw - 1; x++) { const i = y * bw + x; if (D[i]) D[i] = Math.min(D[i], D[i - 1] + 1, D[i - bw] + 1); }
        let maxD = 0;
        for (let y = bh - 2; y > 0; y--) for (let x = bw - 2; x > 0; x--) { const i = y * bw + x; if (D[i]) { D[i] = Math.min(D[i], D[i + 1] + 1, D[i + bw] + 1); if (D[i] > maxD) maxD = D[i]; } }
        const stroke = 2 * maxD - 1;
        // letters have at most 2 holes (B, 8); lattices, mesh and foliage have many
        let holes = 0;
        { const H = new Uint8Array(bw * bh), st = [];
          const fill = (i0) => { st.push(i0); H[i0] = 1; while (st.length) { const i = st.pop(), x = i % bw, y = (i - x) / bw;
            for (const j of [x > 0 ? i - 1 : -1, x < bw - 1 ? i + 1 : -1, y > 0 ? i - bw : -1, y < bh - 1 ? i + bw : -1])
              if (j >= 0 && !H[j] && !D[j]) { H[j] = 1; st.push(j); } } };
          fill(0);
          for (let i = 0; i < bw * bh && holes <= 2; i++) if (!H[i] && !D[i]) { holes++; fill(i); } }
        if (holes > 2) continue;
        if (px.length < fgN * 0.002 && stroke / size > 0.45) continue;
        cands.push({ px, own, under, cl, rgb, weak, size, flat: spread, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 });
      }
    }
    // Keep only text lines (at most 24 marks, flattest background first): a mark needs 2+ same-coloured, similar-sized neighbours sitting
    // on the same line, close together (a word), or must be clearly sizeable on its own.
    // Scattered specks in fur, grass or fruit skin rarely line up like that.
    const keep = cands.filter(c => {
      if (c.px.length >= fgN * 0.002) return true;
      let mates = 0;
      for (const o of cands) {
        if (o === c) continue;
        const r = o.size / c.size; if (r < 0.6 || r > 1.6) continue;
        const m = Math.max(c.size, o.size);
        if (Math.abs(o.cy - c.cy) > 0.4 * m || Math.abs(o.cx - c.cx) > 2.5 * m) continue;
        if (Math.hypot(o.cl[0] - c.cl[0], o.cl[1] - c.cl[1], o.cl[2] - c.cl[2]) > 18) continue;
        if (++mates >= 2) return true;
      }
      return false;
    });
    keep.sort((a, b) => a.flat - b.flat);
    if (keep.length > 24) keep.length = 24;
    for (const { px, own, under, cl, rgb, weak } of keep) {
        // reuse a palette colour when close, otherwise add one (at most 3 extra)
        let best = -1, bd = 18;
        palLab.forEach((q, i) => { const d = Math.hypot(cl[0] - q[0], cl[1] - q[1], cl[2] - q[2]); if (d < bd && i !== under) { bd = d; best = i; } });
        if (best < 0) {
          if (extra.length >= 3) continue;
          best = out.length; out.push(toHex(rgb[0], rgb[1], rgb[2])); palLab.push(cl); extra.push(best);
        }
        // tidy the background around it: blobs where segmentation half-caught the letter
        // go back to the colour it sits on, so only the clean letter shape remains
        const mine = px.filter(p => {
          const l = labels[p]; if (l < 0 || l === under || l === best) return true;
          const pl = rgbToLab(data[p * 4], data[p * 4 + 1], data[p * 4 + 2]), q = palLab[l];
          return Math.hypot(pl[0] - q[0], pl[1] - q[1], pl[2] - q[2]) >= Math.hypot(pl[0] - cl[0], pl[1] - cl[1], pl[2] - cl[2]);
        });
        const mineSet = new Set(mine), keepSeg = new Set(px.filter(p => !mineSet.has(p)));
        for (const p of px) {
          if (keepSeg.has(p)) continue;
          const x = p % w, y = (p - x) / w;
          for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
            const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
            const q = yy * w + xx;
            if (labels[q] >= 0 && labels[q] !== under && !keepSeg.has(q) && (own.has(q) || !weak(q))) labels[q] = under;
          }
        }
        for (const p of mine) text[p] = best;
    }
    return { text, colors: out };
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

  // separable Gaussian blur (edge-clamped), in place
  function gaussKernel(sigma) {
    const r = Math.max(1, Math.ceil(sigma * 3)), k = new Float32Array(2 * r + 1);
    let s = 0;
    for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); s += k[i + r]; }
    for (let i = 0; i < k.length; i++) k[i] /= s;
    return { k, r };
  }
  function boxPass(src, dst, w, h, r, horiz) {
    const n = horiz ? w : h, m = horiz ? h : w, st = horiz ? 1 : w, ls = horiz ? w : 1, inv = 1 / (2 * r + 1);
    for (let j = 0; j < m; j++) {
      const base = j * ls;
      const at = i => src[base + (i < 0 ? 0 : i >= n ? n - 1 : i) * st];
      let acc = 0;
      for (let i = -r; i <= r; i++) acc += at(i);
      for (let i = 0; i < n; i++) { dst[base + i * st] = acc * inv; acc += at(i + r + 1) - at(i - r); }
    }
  }
  function gauss(v, w, h, sigma, tmp) {
    if (sigma <= 0) return v;
    if (sigma > 3) { // three box blurs ~ Gaussian, cost independent of sigma
      const t = tmp || new Float32Array(v.length), r = Math.max(1, Math.round(Math.sqrt(4 * sigma * sigma + 1) / 2 - 0.5));
      for (let it = 0; it < 3; it++) { boxPass(v, t, w, h, r, true); boxPass(t, v, w, h, r, false); }
      return v;
    }
    const { k, r } = gaussKernel(sigma);
    const t = tmp || new Float32Array(v.length);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        let a = 0;
        for (let i = -r; i <= r; i++) { const xx = x + i < 0 ? 0 : x + i >= w ? w - 1 : x + i; a += v[row + xx] * k[i + r]; }
        t[row + x] = a;
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let a = 0;
        for (let i = -r; i <= r; i++) { const yy = y + i < 0 ? 0 : y + i >= h ? h - 1 : y + i; a += t[yy * w + x] * k[i + r]; }
        v[y * w + x] = a;
      }
    }
    return v;
  }

  // Blur each label's indicator and re-assign every pixel to the strongest one.
  // Rounds off jagged stair-steps, spurs and hairline slivers while keeping
  // neighbouring regions tiled (no gaps, no overlaps). Label -1 = background.
  function labelFields(lab, w, h, k, sigma) {
    const N = w * h, tmp = new Float32Array(N), fields = new Array(k + 1).fill(null);
    for (let L = -1; L < k; L++) {
      let any = false;
      for (let i = 0; i < N; i++) if (lab[i] === L) { any = true; break; }
      if (!any) continue;
      const f = new Float32Array(N);
      for (let i = 0; i < N; i++) if (lab[i] === L) f[i] = 1;
      fields[L + 1] = gauss(f, w, h, sigma, tmp);
    }
    return fields;
  }
  function smoothLabels(lab, w, h, k, sigma, allow) {
    if (sigma <= 0) return lab;
    const fields = labelFields(lab, w, h, k, sigma), N = w * h, out = new Int16Array(N);
    for (let i = 0; i < N; i++) {
      const cur = lab[i];
      let best = -Infinity, bl = cur;
      for (let j = 0; j < fields.length; j++) {
        const f = fields[j]; if (!f || f[i] <= best + 1e-6) continue;
        if (allow && j - 1 !== cur && !allow(cur, j - 1)) continue;
        best = f[i]; bl = j - 1;
      }
      out[i] = bl;
    }
    return out;
  }
  function hexToLab(hex) {
    const n = parseInt(hex.slice(1), 16);
    return rgbToLab((n >> 16) & 255, (n >> 8) & 255, n & 255);
  }
  // Signed "how much this pixel belongs to set S" field: (best member) - (best non-member).
  // Its zero level is exactly the argmax boundary, so neighbouring outlines coincide.
  function marginField(fields, members, N) {
    const m = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      let a = -1, b = -1;
      for (let j = 0; j < fields.length; j++) {
        const f = fields[j]; if (!f) continue;
        if (members(j - 1)) { if (f[i] > a) a = f[i]; } else if (f[i] > b) b = f[i];
      }
      m[i] = a - b;
    }
    return m;
  }

  // closed-ring Gaussian smoothing (by arc length ~1px per point)
  function smoothRing(pts, sigma) {
    const n = pts.length;
    if (sigma <= 0 || n < 5) return pts;
    const { k, r } = gaussKernel(sigma);
    const rr = Math.min(r, Math.floor((n - 1) / 2));
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      let x = 0, y = 0, s = 0;
      for (let j = -rr; j <= rr; j++) { const p = pts[(i + j + n) % n], wgt = k[j + r]; x += p[0] * wgt; y += p[1] * wgt; s += wgt; }
      out[i] = [x / s, y / s];
    }
    return out;
  }
  // resample a closed ring to ~even spacing so smoothing acts by distance, not vertex count
  function resample(pts, step) {
    const out = [], n = pts.length;
    let carry = 0;
    for (let i = 0; i < n; i++) {
      const p = pts[i], q = pts[(i + 1) % n];
      const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
      let t = carry;
      while (t < len) { const u = t / len; out.push([p[0] + (q[0] - p[0]) * u, p[1] + (q[1] - p[1]) * u]); t += step; }
      carry = t - len;
    }
    return out.length >= 3 ? out : pts;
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

  // signed field (inside > 0) -> SVG path "d" (evenodd) made of smooth quadratic curves
  function fieldToPath(field, w, h, opts) {
    opts = opts || {};
    const W = w + 2, H = h + 2, v = new Float32Array(W * H).fill(-1);
    let any = false;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const f = field[y * w + x]; v[(y + 1) * W + x + 1] = f; if (f > 0) any = true;
    }
    if (!any) return '';
    const geo = global.d3.contours().size([W, H]).thresholds([0])(v)[0];
    const minRing = opts.minRing ?? 6, sigma = opts.sigma ?? 1.5;
    let d = '';
    const f1 = n => n.toFixed(1);
    for (const poly of geo.coordinates) {
      for (const ring of poly) {
        let pts = ring.slice(0, -1).map(([x, y]) => [x - 1, y - 1]);
        if (pts.length < 3) continue;
        let area = 0;
        for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; area += p[0] * q[1] - q[0] * p[1]; }
        if (Math.abs(area / 2) < minRing) continue;
        pts = smoothRing(resample(pts, 0.5), Math.min(sigma * 2, 0.35 * Math.sqrt(Math.abs(area / 2))));
        // simplify as two open halves split at the point farthest from the start
        let far = 0, fd = -1;
        for (let i = 1; i < pts.length; i++) { const dd = (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2; if (dd > fd) { fd = dd; far = i; } }
        const eps = opts.eps ?? 0.25;
        pts = rdp(pts.slice(0, far + 1), eps).concat(rdp(pts.slice(far).concat([pts[0]]), eps).slice(1, -1));
        if (pts.length < 3) continue;
        // quadratic B-spline through midpoints: curves are C1-smooth, no corners
        const n = pts.length, mid = i => { const p = pts[i % n], q = pts[(i + 1) % n]; return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]; };
        const m0 = mid(0);
        d += 'M' + f1(m0[0]) + ' ' + f1(m0[1]);
        for (let i = 1; i <= n; i++) { const c = pts[i % n], m = mid(i); d += 'Q' + f1(c[0]) + ' ' + f1(c[1]) + ' ' + f1(m[0]) + ' ' + f1(m[1]); }
        d += 'Z';
      }
    }
    return d;
  }

  // binary mask -> path (used for cutting templates)
  function maskToPath(mask, w, h, opts) {
    opts = opts || {};
    const v = new Float32Array(w * h);
    for (let i = 0; i < v.length; i++) v[i] = mask[i] ? 1 : 0;
    gauss(v, w, h, opts.blur ?? 1);
    for (let i = 0; i < v.length; i++) v[i] -= 0.5;
    return fieldToPath(v, w, h, opts);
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
    // r: Kuwahara radius, min: smallest piece (share of patch area),
    // shape: label-smoothing sigma (px), line: outline-smoothing sigma (px)
    // sp: superpixels, objects: most shapes kept before colouring, cut: merge cost that counts as a real outline
    1: { r: 5, min: 0.008, shape: 3.2, line: 2.2, sp: 300, objects: 8, cut: 400, pieces: 8 }, 2: { r: 4, min: 0.004, shape: 2.6, line: 1.8, sp: 500, objects: 14, cut: 280, pieces: 14 },
    3: { r: 3, min: 0.003, shape: 2.0, line: 1.5, sp: 800, objects: 24, cut: 200, pieces: 26 }, 4: { r: 2, min: 0.001, shape: 1.5, line: 1.1, sp: 1200, objects: 40, cut: 140, pieces: 35 },
    5: { r: 1, min: 0.0004, shape: 1.0, line: 0.8, sp: 1800, objects: 64, cut: 100, pieces: 55 }
  };

  const SIMILAR_DE = 12; // Lab ΔE below which two block colours count as 'shading of one area'

  // Stage A (slow): smoothing, object regions, then colours. Cache by (k, detail).
  function stageA(imageData, k, detail) {
    const { width: w, height: h, data } = imageData;
    const cfg = DETAIL[detail] || DETAIL[3];
    let px = kuwahara(data, w, h, cfg.r);
    if (cfg.r >= 3) px = kuwahara(px, w, h, Math.max(1, cfg.r - 1));
    const q = segment(px, w, h, k, cfg);
    const t = detectText(data, w, h, q.labels, q.colors);
    return { w, h, k: t.colors.length, labels: q.labels, baseColors: t.colors, text: t.text, sal: q.sal };
  }

  // Stage A guided by AI parts: the model's parts (face, strap, dial...) act as firm
  // outlines that merging won't cross; inside each part the usual detail and colour
  // logic still keeps eyes, noses and text.
  function stageAFromParts(imageData, parts, k, detail) {
    const { width: w, height: h, data } = imageData;
    const cfg = DETAIL[detail] || DETAIL[3];
    let px = kuwahara(data, w, h, cfg.r);
    if (cfg.r >= 3) px = kuwahara(px, w, h, Math.max(1, cfg.r - 1));
    const q = segment(px, w, h, k, cfg, parts);
    const t = detectText(data, w, h, q.labels, q.colors);
    return { w, h, k: t.colors.length, labels: q.labels, baseColors: t.colors, text: t.text, sal: q.sal };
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
    const labC = A.baseColors.map(hexToLab);
    // Small pieces that clearly stand out (ΔE > 30 from what would swallow them) are
    // important details, not noise: keep them down to a third of the usual minimum.
    const important = (l, into, area) => {
      if (into < 0 || area < minArea / 3) return false;
      const p = labC[l], q = labC[into];
      return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) > 35;
    };
    const sal = A.sal && A.sal.length === w * h ? A.sal : null;
    mergeSmall(lab, w, h, minArea, important, sal);
    // user erasing: tap points -> remove that connected piece
    // text pieces (letters, markers) as their own connected parts
    const T = A.text && A.text.length === w * h ? A.text : null;
    const tc = T ? components(T, w, h).comp : null, tOff = new Set();
    for (const pt of settings.erased || []) {
      const x = Math.round(pt[0] * (w - 1)), y = Math.round(pt[1] * (h - 1));
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      if (T) { // a tap on (or right next to) a letter erases just that letter
        let hit = -1;
        for (let dy = -1; dy <= 1 && hit < 0; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < w && yy < h && T[yy * w + xx] >= 0) { hit = tc[yy * w + xx]; break; }
        }
        if (hit >= 0 && !tOff.has(hit)) { tOff.add(hit); continue; }
      }
      const { comp } = components(lab, w, h);
      const c = comp[y * w + x];
      if (lab[y * w + x] < 0) continue;
      for (let i = 0; i < lab.length; i++) if (comp[i] === c) lab[i] = -1;
    }
    if ((settings.erased || []).length) mergeSmall(lab, w, h, minArea, important, sal);
    // Borders between similar colours (shading bands) are where noise makes the
    // worst wobble, so straighten those hard; crisp, high-contrast edges are left alone.
    const similar = (a, b) => {
      if (a < 0 || b < 0) return false;
      const p = labC[a], q = labC[b];
      return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < SIMILAR_DE;
    };
    lab = smoothLabels(lab, w, h, k, Math.max(4, 0.02 * Math.max(w, h)) * Math.max(0.75, cfg.shape / 2), similar);
    // round off stair-steps and slivers everywhere, then re-absorb any crumbs that created
    lab = smoothLabels(lab, w, h, k, cfg.shape);
    mergeSmall(lab, w, h, minArea, important, sal);
    // Piece budget: a patch someone can actually cut and sew. Fold the least important
    // pieces (small AND unremarkable) into their neighbours until the count fits the
    // detail level; a small eye or nose outranks a big patch of grass texture.
    for (let pass = 0; pass < 4; pass++) {
      const { comp, list } = components(lab, w, h), cs = sal ? compSal(comp, list.length, sal) : null;
      const score = c => c.area * (cs ? 0.15 + 4 * cs[c.id] * cs[c.id] : 1);
      const fg = list.filter(c => c.label >= 0);
      if (fg.length <= cfg.pieces) break;
      const cutoff = fg.map(score).sort((a, b) => a - b)[fg.length - cfg.pieces - 1];
      const fold = new Set(fg.filter(c => score(c) <= cutoff).map(c => c.id));
      mergeSmall(lab, w, h, 0, null, null, fold);
    }
    // stamp text back on top of whatever survived cleanup (never onto erased/background)
    const hasText = new Set();
    if (T) for (let i = 0; i < lab.length; i++) {
      if (T[i] < 0 || lab[i] < 0 || tOff.has(tc[i])) continue;
      lab[i] = find(T[i]); hasText.add(lab[i]);
    }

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
    // light blur of the final labels gives sub-pixel boundaries shared by neighbours
    const fields = labelFields(lab, w, h, k, 0.9), N = w * h;
    const ring = { sigma: cfg.line, minRing: Math.max(6, minArea * 0.5) };
    const layers = order.map((L, idx) => ({
      label: L, index: idx, area: areas.get(L) / total,
      // with text on top, every layer must keep letter-sized holes or it paints over them
      path: fieldToPath(marginField(fields, l => l === L, N), w, h, hasText.size ? { sigma: cfg.line, minRing: 3 } : ring)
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
      silPath: fieldToPath(marginField(fields, l => l >= 0, N), w, h, ring),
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
      out[i] = maskToPath(t, w, h, { blur: 1, sigma: 1.5 });
      for (let p = 0; p < t.length; p++) if (masks[i][p]) upper[p] = 1;
    }
    const backing = maskToPath(dilate(sil, w, h, Math.max(2, allowPx * 2)), w, h, { blur: 2, sigma: 2 });
    return { pieces: out, backing };
  }

  // ---------- offline background removal (fallback when the AI model is unavailable) ----------
  // Flood-fills from the image border through pixels close to the border's colors.
  // Works well for plain / even backgrounds. Returns the fraction removed, or 0 if it gave up.
  function removeBackgroundSimple(imageData, tol) {
    const { width: w, height: h, data } = imageData;
    const N = w * h;
    tol = tol || 14; // Lab distance
    const lab = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
      const L = rgbToLab(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
      lab[i * 3] = L[0]; lab[i * 3 + 1] = L[1]; lab[i * 3 + 2] = L[2];
    }
    const dist = (i, j) => {
      const a = lab[i * 3] - lab[j * 3], b = lab[i * 3 + 1] - lab[j * 3 + 1], c = lab[i * 3 + 2] - lab[j * 3 + 2];
      return Math.sqrt(a * a + b * b + c * c);
    };
    // Seeds: opaque border pixels. Each seed remembers its origin color so gradients are followed
    // step by step (neighbor-to-neighbor) but cannot drift too far from where they started.
    const bg = new Uint8Array(N), origin = new Int32Array(N).fill(-1);
    const queue = new Int32Array(N); let qh = 0, qt = 0;
    const seed = i => { if (!bg[i] && data[i * 4 + 3] >= 128) { bg[i] = 1; origin[i] = i; queue[qt++] = i; } };
    for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
    while (qh < qt) {
      const i = queue[qh++], x = i % w, y = (i / w) | 0;
      const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1];
      for (const j of nb) {
        if (j < 0 || bg[j] || data[j * 4 + 3] < 128) continue;
        if (dist(i, j) <= tol * 0.35 && dist(origin[i], j) <= tol * 2.5) { bg[j] = 1; origin[j] = origin[i]; queue[qt++] = j; }
      }
    }
    let removed = 0;
    for (let i = 0; i < N; i++) if (bg[i] || data[i * 4 + 3] < 128) removed++;
    const frac = removed / N;
    // Nothing found, or it ate (almost) everything: the background isn't plain enough.
    if (frac < 0.03 || frac > 0.97) return 0;
    for (let i = 0; i < N; i++) if (bg[i]) data[i * 4 + 3] = 0;
    return frac;
  }

  global.PatchPipeline = { stageA, stageAFromParts, stageB, templates, removeBackgroundSimple };
})(typeof self !== 'undefined' ? self : this);
