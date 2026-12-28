# Pano Editor

A small, dependency-free, standalone photo-navigator editor — a lighter alternative
to full 360° panorama tours. Instead of stitched panoramas, it works with discrete
flat photos arranged around points of interest ("sets"), navigated by clicking
directly on the currently displayed photo (Myst/QuickTime-VR style), similar in
spirit to how Google Street View lets you click your way through a space, but
without any panorama stitching or distortion.

It's built as the editor half of a two-part tool: this app produces the project
data; a separate viewer (not yet built) will consume it to let visitors browse
the result on a real website.

## Concept

- A **set** is one physical spot/viewpoint: a ring of angular **slots** (e.g. 24,
  15° apart), each holding an ordered **depth sequence** of photos — representing
  walking further in that direction before "arriving" at something.
- The editor shows the actual current photo full-size, with a center crosshair
  representing "you are here."
- **Clicking directly on the photo** resolves navigation automatically:
  - click **angle** (relative to the photo's center) → nearest slot (direction)
  - click **distance** from center → depth index within that slot's photo sequence
- **"Naprej" (Next) hotspots** are the only manually-targeted links: placed at an
  exact point on a photo (e.g. a doorway) with a manually chosen target **set** —
  there's no way to infer a different physical location from geometry alone.

## Status

Editor only, for now. The viewer (the public-facing navigator a visitor would
actually use on a website) has not been built yet.

## Storage

Two interchangeable storage modes:

- **Project folder (recommended)** — using the browser's File System Access API,
  the editor reads/writes a real folder on disk: a top-level `project.json` index,
  one subfolder per set (`set-<id>/meta.json` + the actual image files). This
  keeps images as normal files instead of base64 blobs, and lets you import a
  single set's folder back in for a correction. Chromium-based browsers only
  (Chrome, Edge) — not supported in Firefox/Safari.
- **In-browser only (fallback)** — when no folder is connected, the project
  autosaves to `localStorage` as one JSON blob with images embedded as base64.
  Works in any browser, but is less suited to large projects.

Export/Import JSON (the same base64-embedded format) is always available
regardless of mode, for backups or moving a project between machines.

## Running locally

Any static file server works, e.g.:

```bash
python3 -m http.server 8743
```

Then open `http://localhost:8743/`.

## Files

- `index.html`, `app.js`, `style.css` — the editor (plain JS, no build step, no
  dependencies).
- `viewer.html`, `viewer.js`, `viewer.css` — an early viewer skeleton; **currently
  stale**, built against an earlier/abandoned data model and not yet updated to
  match the editor's current schema.
