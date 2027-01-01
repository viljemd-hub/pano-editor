# Pano Editor

**Free and open-source** (MIT license) — use it, modify it, embed it on your
own site, no strings attached. See [LICENSE](LICENSE).

> [See it in action / project page →](https://apartmamatevz.si/pano-editor/)

A small, dependency-free, standalone photo-navigator **editor + viewer**. A lighter
alternative to full 360° panorama tours: instead of stitched panoramas, it works
with discrete flat photos arranged around a viewpoint ("sets"), navigated by
clicking directly on the currently displayed photo (Myst/QuickTime-VR style),
similar in spirit to how Google Street View lets you click your way through a
space, but without any panorama stitching or distortion.

Two companion apps, sharing one project format:

- **Editor** (`index.html`) — where you build the tour: upload photos, arrange
  them into sets, place "Next" hotspots to link one set to another.
- **Viewer** (`viewer.html`) — the public-facing navigator a site visitor uses:
  a gallery of sets to pick from, then a panorama view with smooth crossfade
  transitions between photos.

## Concept

- A **set** is one physical viewpoint: a ring of angular **slots** (e.g. 12,
  30° apart), each holding **at most one photo**. No depth dimension — one
  photo per direction.
- **Clicking the photo** steps you left or right: the horizontal distance from
  where you click to the photo's center decides how many slots you move (1–3),
  and which side you clicked decides the direction. A small dead zone at the
  center ignores near-center clicks.
- **"Next" hotspots** are manually placed points on a photo (e.g. a doorway)
  with a manually chosen target — the explicit way to link one viewpoint to
  another. Unlimited hotspots per photo, each can target a different place.
  A target is either:
  - a **set** within the same project (walking from the living room into the
    kitchen), or
  - a **different project**, by an arbitrary text key you choose (e.g. a
    different apartment's own tour). The viewer can't resolve this on its own
    — it only ever loads one project at a time — so it dispatches a
    `panoProjectLink` `CustomEvent` (`detail: { targetProject }`) on
    `document` and stops there; the page embedding the viewer listens for it
    and decides what that key means (typically: navigate to its own URL for
    that project, the same way it already picks which project to load in the
    first place — see **Deploying multiple projects** below). Nothing happens
    if no one's listening, so a standalone viewer with no such page logic
    just ignores these markers.
- **Entry direction (0°)** — any slot in a set can be marked as the one shown
  first when a visitor opens that set.

## Building a tour (editor)

1. Create a set (or use **"+ Zajemi mapo slik"** / "capture photo folder" to
   bulk-import an entire folder of already-taken photos at once — they're
   placed evenly around the set in filename order).
2. Upload or drag photos into individual direction slots, or widen/narrow the
   number of slots per set at any time (existing photos are preserved and
   redistributed).
3. Add "Next" hotspots where a tour should jump to another set (e.g. a
   doorway), and pick each hotspot's target set from a dropdown.
4. Optionally mark a slot as the set's entry direction (0°).
5. Export the project, or — in Chromium browsers — work directly against a
   project folder on disk (see **Storage** below).

## Sharing a link to the viewer

Once a project folder is connected (Chromium/Edge only, see **Storage**
below), the editor's header shows an **"Ogled"** (preview) field with a
guessed viewer URL — `<folder-name>/`, assuming the project folder sits next
to `viewer.html` on your site; edit the field if your layout differs.
**"Kopiraj povezavo"** copies the full link, **"Odpri"** opens it directly —
handy for handing the right link to someone less comfortable with the setup
themselves, including an AI agent asked to help install it.

## Browsing a tour (viewer)

Open `viewer.html?dir=path/to/project` (the production path: loads a folder
exported by the editor over plain HTTP, no browser APIs beyond `fetch`) or use
the **"Import JSON (test)"** button to load a single exported `.json` file
without a deployed folder — a quick way to preview a project without setting
up hosting. *(The test-import button is meant to be hidden before a public
launch; it's left in during the testing period.)*

### Deploying multiple projects (e.g. one per apartment)

Nothing special is needed for this - `viewer.html?dir=` is already generic, so
each project just gets its own folder and its own `deploy_pano.py` destination
(see above). A "project key" for a cross-project hotspot is just whatever
string your own page's URL scheme already uses to pick which `?dir=` to load
(a route, an id, a query param) - the hotspot doesn't need to know the real
path, only the page wiring the viewer does, same as any other internal link
on your site.
The viewer shows a gallery of sets to choose from, then the chosen set's
panorama view: click the photo to step between directions, click a "Next"
hotspot dot to jump to a linked set, or use the on-screen arrows / arrow keys.
Transitions between photos crossfade smoothly.

## Storage

Two interchangeable storage modes in the editor:

- **Project folder (recommended)** — using the browser's File System Access
  API, the editor reads/writes a real folder on disk: a top-level
  `project.json` index, one subfolder per set (`set-<id>/meta.json` + the
  actual image files). This keeps images as normal files instead of base64
  blobs, and is the format the viewer loads directly via `?dir=`. Chromium-
  based browsers only (Chrome, Edge) — not supported in Firefox/Safari.
- **In-browser only (fallback)** — when no folder is connected, the project
  autosaves to `localStorage` as one JSON blob with images embedded as base64.
  Works in any browser, but is less suited to large projects.

Export/Import JSON (the same base64-embedded format) is always available
regardless of mode, for backups, moving a project between machines, or quick
previews in the viewer's test-import button. In Chromium browsers, Import JSON
opens through the File System Access API and keeps the picked file's handle;
a **"Shrani"** (save) button then appears to write changes straight back to
that same file — same name, same location, no save-as dialog each time.

## Deploying a project folder to your website

`deploy_pano.py` automates the "resize photos for the web, then upload" step
for a project folder: it builds a compressed copy (longest side resized,
JPEG re-encoded, EXIF rotation baked in correctly) in a temp directory, rsyncs
*that copy* to a remote path over SSH, and fixes the remote files' group/
permissions — all without ever touching your original project folder.

```bash
python3 deploy_pano.py ./my-project user@yourhost.example:/var/www/html/pano/
```

Options: `--max-size` (default 1800px), `--quality` (default 82, JPEG),
`--group` (default `www-data`, the group the deployed files get `chgrp`'d to),
`--dry-run` (build the compressed copy locally and stop, without deploying —
useful to sanity-check file sizes first). Requires Pillow (`pip install
pillow`) locally and SSH access to the destination; the remote path just
needs to be a folder a web server can read.

The editor's header has a matching **"Pošlji na domačo stran"** ("send to the
homepage") helper: fill in your local project path and remote destination
once (remembered per-browser via `localStorage`, never sent anywhere) and it
builds the exact `deploy_pano.py` command above, ready to copy into a
terminal. The browser itself can't run SSH/rsync, so this only assembles the
command — it doesn't execute it.

## Running locally

Any static file server works, e.g.:

```bash
python3 -m http.server 8743
```

Then open `http://localhost:8743/` for the editor, or
`http://localhost:8743/viewer.html` for the viewer.

## Files

- `index.html`, `app.js`, `style.css` — the editor (plain JS, no build step,
  no dependencies).
- `viewer.html`, `viewer.js`, `viewer.css` — the viewer (plain JS, no build
  step, no dependencies; intentionally not sharing code with the editor).

## Getting help from an AI agent

If you're using an AI coding or browser agent (Claude, ChatGPT, Cursor, …) to
install this or to get a working viewer link, point it at
**[AGENTS.md](AGENTS.md)** — it has the exact steps, including how to read the
generated link straight out of the editor's "Ogled" field.

## Part of the CM Ecosystem

Pano Editor is a standalone, independent tool — no account, no dependency on
anything else here — but it's also a contribution to the **CM Ecosystem**, a
set of free/open-source tools originally built for running [Apartma
Matevž](https://apartmamatevz.si), a short-term rental, and released publicly
for other hosts to use:

- **[CM Free](https://github.com/viljemd-hub/channel-manager)** — a free,
  self-hosted booking/reservation manager for small STR owners ([live
  demo](http://cmfree.duckdns.org/app/)).
- **[CM Relay](https://github.com/viljemd-hub/cm-relay-repo)** — OTA channel
  management (Booking.com, Airbnb, …) for CM installations and other PMS/CM
  software, via [cmrelay.eu](https://cmrelay.eu).

Pano Editor doesn't need either of these — it works on its own for any
website — but if you're a short-term rental host already looking at ways to
present your place better, the rest of the ecosystem may be worth a look too.
