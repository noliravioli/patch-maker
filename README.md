# Patch Maker

Photo → outline → color blocks → appliqué templates. Static web app (PWA) that runs fully on-device on iPhone/iPad. No build step, no server, no AI tokens.

**Privacy:** photos never leave the device and are not saved. Saved patches keep only the flat color design (no photo). The AI background remover runs on-device; it only downloads its model.

## Run locally
```
python3 -m http.server 8000
```
Then open http://localhost:8000.

## Structure
- `index.html`: screens (Home, Crop, Editor)
- `js/aipatch.js`: optional AI first draft (SlimSAM "segment anything", on-device via transformers.js)
- `js/pipeline.js`: image → regions → vector paths (Kuwahara smoothing, superpixels + region merging for object shapes, then colour palette, cleanup, d3-contour tracing, appliqué templates)
- `js/app.js`: UI, IndexedDB saves, crop, editor, export (Print/PDF, PSD for Procreate, PNG, SVG)
- `css/app.css`: styles + print layout
- `sw.js`: offline cache (bump `VERSION` when files change)
- `vendor/`: d3-array, d3-contour, ag-psd

## Deploy
GitHub Pages from the `main` branch root.
