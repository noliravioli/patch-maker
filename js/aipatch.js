/* AI patch draft: an on-device "segment anything" model (SlimSAM via transformers.js, Apache-2.0)
   finds the parts of the object (strap, case, dial, hands...). The patch pipeline then
   snaps those parts to the photo's edges and gives each one a real colour from the photo.
   Runs fully in the browser. The model (~12 MB) downloads once, then works offline. */
(function (global) {
  'use strict';
  const LIB = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm';
  const MODEL = 'Xenova/slimsam-77-uniform';
  const REV = '5850ab45f587c112167512ffef949107115e26a0'; // pinned model version (Apache-2.0)
  const GRID = 8;           // prompt points per side (8x8 grid, only on the object)
  const MIN_IOU = 0.8;      // model's own confidence in a mask
  const DUP = 0.85;         // masks overlapping more than this are the same part

  let loaded = null;
  function load(progress) {
    if (!loaded) loaded = (async () => {
      const T = await import(LIB);
      T.env.allowLocalModels = false;
      const cb = p => { if (p && p.status === 'progress' && p.total) progress && progress(p.loaded / p.total); };
      const [model, processor] = await Promise.all([
        T.SamModel.from_pretrained(MODEL, { revision: REV, dtype: 'q8', progress_callback: cb }),
        T.AutoProcessor.from_pretrained(MODEL, { revision: REV, progress_callback: cb })
      ]);
      return { T, model, processor };
    })().catch(err => { loaded = null; throw err; });
    return loaded;
  }

  // imageData: the work image (alpha 0 = background already removed).
  // Returns Int32Array part id per pixel (-1 = none), or null if nothing was found.
  async function findParts(imageData, onStatus) {
    const status = onStatus || (() => {});
    status('Loading AI patch maker…');
    const { T, model, processor } = await load(f => status(`Downloading AI model… ${Math.round(f * 100)}%`));
    const { width: w, height: h, data } = imageData;
    status('AI is looking at your photo…');
    const image = new T.RawImage(new Uint8ClampedArray(data), w, h, 4).rgb();
    const inputs = await processor(image);
    const emb = await model.get_image_embeddings(inputs);
    const [rh, rw] = inputs.reshaped_input_sizes[0];

    // prompt points: a grid over the object (skip transparent background)
    const pts = [];
    for (let gy = 0; gy < GRID; gy++) for (let gx = 0; gx < GRID; gx++) {
      const x = Math.round((gx + 0.5) * w / GRID), y = Math.round((gy + 0.5) * h / GRID);
      if (data[(y * w + x) * 4 + 3] >= 128) pts.push([x, y]);
    }
    if (!pts.length) return null;

    const N = w * h, masks = [];
    // decode the prompts in batches (one model call per batch); fall back to one at a time
    let B = 16;
    const decode = async batch => {
      const input_points = new T.Tensor('float32', batch.flatMap(([x, y]) => [x * rw / w, y * rh / h]), [1, batch.length, 1, 2]);
      const input_labels = new T.Tensor('int64', batch.map(() => 1n), [1, batch.length, 1]);
      return model({ ...emb, input_points, input_labels });
    };
    for (let i0 = 0; i0 < pts.length; i0 += B) {
      status(`AI is finding parts… ${Math.round(i0 / pts.length * 100)}%`);
      let batch = pts.slice(i0, i0 + B), out;
      try { out = await decode(batch); } catch (err) {
        if (B === 1) throw err;
        B = 1; i0 -= 1; continue; // this model build can't batch: go one by one
      }
      const iouAll = out.iou_scores.data, L = out.pred_masks.data;
      const [, , , mh, mw] = out.pred_masks.dims;
      const sx = (rw / 1024) * mw / w, sy = (rh / 1024) * mh / h;
      for (let j = 0; j < batch.length; j++) {
        // three candidate masks per point (whole object / part / sub-part); take the most
        // confident one, preferring the middle "part" level when it's nearly as good
        const iou = iouAll.subarray(j * 3, j * 3 + 3);
        let best = 0;
        for (let m = 1; m < 3; m++) if (iou[m] > iou[best] - (m === 1 ? 0.03 : 0)) best = m;
        if (iou[best] < MIN_IOU) continue;
        const off = (j * 3 + best) * mh * mw;
        // compare at the model's own 256x256 resolution (fast); upsample only the keepers
        const vw = Math.ceil(rw / 1024 * mw), vh = Math.ceil(rh / 1024 * mh);
        const low = new Uint8Array(vw * vh); let area = 0;
        for (let y = 0; y < vh; y++) for (let x = 0; x < vw; x++) if (L[off + y * mw + x] > 0) { low[y * vw + x] = 1; area++; }
        if (area < vw * vh * 0.002) continue;
        let dup = false;
        for (const m of masks) {
          let inter = 0; for (let q = 0; q < low.length; q++) if (low[q] && m.low[q]) inter++;
          if (inter / Math.min(area, m.area) > DUP && Math.max(area, m.area) / Math.min(area, m.area) < 1.6) { dup = true; break; }
        }
        if (dup) continue;
        const logits = L.slice(off, off + mh * mw);
        masks.push({ low, area, logits, mh, mw, sx, sy });
      }
      await new Promise(r => setTimeout(r)); // keep the page responsive
    }
    if (!masks.length) return null;
    // upsample the kept masks (bilinear on the logits) to the work image
    for (const m of masks) {
      const { logits: L, mh, mw, sx, sy } = m, mask = new Uint8Array(N); let area = 0;
      for (let py = 0; py < h; py++) {
        const fy = Math.min(mh - 1.001, py * sy), y0 = fy | 0, ty = fy - y0;
        for (let px = 0; px < w; px++) {
          const p = py * w + px; if (data[p * 4 + 3] < 128) continue;
          const fx = Math.min(mw - 1.001, px * sx), x0 = fx | 0, tx = fx - x0;
          const a = L[y0 * mw + x0], b = L[y0 * mw + x0 + 1], c = L[(y0 + 1) * mw + x0], d = L[(y0 + 1) * mw + x0 + 1];
          if ((a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty > 0) { mask[p] = 1; area++; }
        }
      }
      m.mask = mask; m.area = area;
    }
    // paint big parts first, smaller parts on top (a dial sits on a case)
    masks.sort((a, b) => b.area - a.area);
    const parts = new Int32Array(N).fill(-1);
    masks.forEach((m, id) => { for (let p = 0; p < N; p++) if (m.mask[p]) parts[p] = id; });
    return parts;
  }

  global.AIPatch = { findParts, preload: () => load() };
})(typeof self !== 'undefined' ? self : this);
