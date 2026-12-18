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
        pts = smoothRing(resample(pts, 0.5), sigma * 2);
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
    1: { r: 5, min: 0.008, shape: 3.2, line: 2.2 }, 2: { r: 4, min: 0.004, shape: 2.6, line: 1.8 },
    3: { r: 3, min: 0.002, shape: 2.0, line: 1.5 }, 4: { r: 2, min: 0.001, shape: 1.5, line: 1.1 },
    5: { r: 1, min: 0.0004, shape: 1.0, line: 0.8 }
  };

  const SIMILAR_DE = 12; // Lab ΔE below which two block colours count as 'shading of one area'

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
    // Borders between similar colours (shading bands) are where noise makes the
    // worst wobble, so straighten those hard; crisp, high-contrast edges are left alone.
    const labC = A.baseColors.map(hexToLab);
    const similar = (a, b) => {
      if (a < 0 || b < 0) return false;
      const p = labC[a], q = labC[b];
      return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < SIMILAR_DE;
    };
    lab = smoothLabels(lab, w, h, k, Math.max(4, 0.02 * Math.max(w, h)) * Math.max(0.75, cfg.shape / 2), similar);
    // round off stair-steps and slivers everywhere, then re-absorb any crumbs that created
    lab = smoothLabels(lab, w, h, k, cfg.shape);
    mergeSmall(lab, w, h, minArea);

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
      path: fieldToPath(marginField(fields, l => l === L, N), w, h, ring)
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

  global.PatchPipeline = { stageA, stageB, templates, removeBackgroundSimple };
})(typeof self !== 'undefined' ? self : this);
