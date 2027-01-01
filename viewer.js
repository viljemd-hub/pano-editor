(() => {
  "use strict";

  // Mirrors app.js's click model exactly: which half of the photo you click
  // picks left/right, how far from the centerline picks step size (1-3
  // slots). A "Naprej" hotspot near the click point pre-empts stepping and
  // jumps straight to its target set's entry direction instead.
  const CENTER_DEADZONE = 0.04;
  const CLICK_STEP_MAX = 3;
  const HOTSPOT_HIT_RADIUS_PX = 13; // fixed screen radius, not normalized - stays an easy target regardless of photo/display size
  const HOTSPOT_SIZE_DEFAULT = 16; // px, when the project predates this being a saved setting
  const HOTSPOT_SHAPE_DEFAULT = "arrow";

  let project = null; // { sets: [{id, name, slotCount, slots: [{angle, image:{src,nextHotspots}|null}]}] }
  let currentSetId = null;
  let currentSlotIndex = 0;

  const galleryView = document.getElementById("gallery");
  const viewerView = document.getElementById("viewer");
  const galleryGrid = document.getElementById("galleryGrid");
  const galleryEmpty = document.getElementById("galleryEmpty");
  const stageEl = document.getElementById("stage");
  const hotspotLayer = document.getElementById("hotspotLayer");
  // Two stacked <img> layers so a crossfade can show the incoming photo
  // fading IN while the outgoing one fades OUT at the same time (a single
  // <img> fading out-then-in dips to black in between). frontImg always
  // points at whichever one currently holds the CURRENT slot's photo -
  // that's the one click/hotspot math measures against.
  let frontImg = document.getElementById("stageImgA");
  let backImg = document.getElementById("stageImgB");
  // Bumped on every renderStage() call; an in-flight image's onload checks
  // this before touching classList, so a fast second tap (before the first
  // photo finishes loading) can't have its *stale* onload fire later and
  // fight the newer transition's state - which otherwise can leave both
  // layers without "visible", showing the stage's black background through.
  let renderToken = 0;
  let pendingHideTimer = null;
  const caption = document.getElementById("caption");
  const importInput = document.getElementById("importInput");

  importInput.addEventListener("change", onImport);
  document.getElementById("btnClose").addEventListener("click", showGallery);
  // Without stopPropagation, this click also bubbles to the stage's own
  // click-to-navigate handler below, so one tap on these buttons stepped
  // by several slots instead of one.
  document.getElementById("btnPrev").addEventListener("click", (e) => { e.stopPropagation(); step(-1); });
  document.getElementById("btnNext").addEventListener("click", (e) => { e.stopPropagation(); step(1); });
  stageEl.addEventListener("click", onStageClick);

  // Hotspots are positioned in absolute pixels from drawHotspots(); redraw
  // them after a resize/orientation change so they stay on the doorways
  // instead of drifting with the old, now-stale rect.
  let resizeRedrawTimer;
  window.addEventListener("resize", () => {
    clearTimeout(resizeRedrawTimer);
    resizeRedrawTimer = setTimeout(() => {
      const set = getSet(currentSetId);
      const slot = set && set.slots[currentSlotIndex];
      if (!slot || !slot.image) return;
      hotspotLayer.innerHTML = "";
      drawHotspots(slot.image.nextHotspots, frontImg);
    }, 200);
  });
  document.addEventListener("keydown", (e) => {
    if (!viewerView.classList.contains("active")) return;
    if (e.key === "ArrowLeft") step(-1);
    else if (e.key === "ArrowRight") step(1);
    else if (e.key === "Escape") showGallery();
  });

  // ---------- Loading ----------
  // Two sources, normalized to the same in-memory shape. Production serves
  // the editor's folder-mode output (project.json + set-<id>/meta.json +
  // real image files) over plain HTTP - no File System Access API, that is
  // editor-only. The JSON importer is just a quick way to test without a
  // real deployed folder.

  async function onImport(e) {
    const file = e.target.files[0];
    if (!file) return;
    const text = await file.text();
    try {
      loadFromExportedJson(JSON.parse(text));
    } catch (err) {
      galleryEmpty.textContent = "Napaka pri branju JSON: " + err.message;
      galleryEmpty.classList.remove("hidden");
    }
    e.target.value = "";
  }

  function loadFromExportedJson(data) {
    project = {
      hotspotSize: data.hotspotSize || HOTSPOT_SIZE_DEFAULT,
      hotspotShape: data.hotspotShape || HOTSPOT_SHAPE_DEFAULT,
      sets: data.sets.map((s) => ({
        id: s.id,
        name: s.name,
        slotCount: s.slotCount,
        slots: s.slots.map(normalizeInlineSlot),
      })),
    };
    renderGallery();
  }

  function normalizeInlineSlot(raw) {
    let image = null;
    if (raw.image) {
      image = { src: raw.image.src, nextHotspots: raw.image.nextHotspots || [] };
    } else if (Array.isArray(raw.images)) {
      const real = raw.images.find((im) => im && im.src);
      if (real) image = { src: real.src, nextHotspots: real.nextHotspots || [] };
    }
    return { angle: raw.angle, image };
  }

  async function loadFromFolder(dir) {
    const base = dir.endsWith("/") ? dir : dir + "/";
    const res = await fetch(base + "project.json");
    if (!res.ok) throw new Error(`project.json ni dosegljiv (${res.status})`);
    const proj = await res.json();
    const sets = [];
    for (const s of proj.sets) {
      const setBase = `${base}${s.dir}/`;
      const metaRes = await fetch(setBase + "meta.json");
      if (!metaRes.ok) continue;
      const meta = await metaRes.json();
      sets.push({
        id: s.id,
        name: meta.name || s.name,
        slotCount: meta.slotCount,
        slots: meta.slots.map((sl) => normalizeFolderSlot(sl, setBase)),
      });
    }
    project = { sets, hotspotSize: proj.hotspotSize || HOTSPOT_SIZE_DEFAULT, hotspotShape: proj.hotspotShape || HOTSPOT_SHAPE_DEFAULT };
    renderGallery();
  }

  function normalizeFolderSlot(raw, setBase) {
    const imgMeta = raw.image || (Array.isArray(raw.images) ? raw.images.find((im) => im && im.file) : null);
    const image = imgMeta && imgMeta.file
      ? { src: setBase + imgMeta.file, nextHotspots: imgMeta.nextHotspots || [] }
      : null;
    return { angle: raw.angle, image };
  }

  // ---------- Gallery (room picker) ----------

  function hasRealImage(slot) {
    return !!(slot.image && slot.image.src);
  }

  function entrySlotIndex(set) {
    if (hasRealImage(set.slots[0])) return 0;
    const i = set.slots.findIndex(hasRealImage);
    return i >= 0 ? i : 0;
  }

  function renderGallery() {
    galleryGrid.innerHTML = "";
    const sets = project.sets.filter((s) => s.slots.some(hasRealImage));
    galleryEmpty.classList.toggle("hidden", sets.length > 0);

    for (const set of sets) {
      const idx = entrySlotIndex(set);
      const slot = set.slots[idx];

      const item = document.createElement("div");
      item.className = "galleryItem";

      const img = document.createElement("img");
      img.loading = "lazy";
      img.src = slot.image.src;
      item.appendChild(img);

      const label = document.createElement("div");
      label.className = "label";
      label.textContent = set.name;
      item.appendChild(label);

      item.addEventListener("click", () => openSet(set.id));
      galleryGrid.appendChild(item);
    }
  }

  // ---------- Viewer ----------

  function getSet(id) {
    return project.sets.find((s) => s.id === id);
  }

  function openSet(setId) {
    const set = getSet(setId);
    if (!set) return;
    currentSetId = setId;
    currentSlotIndex = entrySlotIndex(set);
    galleryView.classList.remove("active");
    viewerView.classList.add("active");
    renderStage();
  }

  function showGallery() {
    viewerView.classList.remove("active");
    galleryView.classList.add("active");
  }

  // Same letterbox math as the editor: the photo is object-fit: contain
  // inside #stage, and both the stored hotspot coordinates and the click
  // math are normalized to the photo's own content rect, not the stage's.
  function getPhotoRect(img) {
    const cr = stageEl.getBoundingClientRect();
    const nw = img.naturalWidth || 1, nh = img.naturalHeight || 1;
    const cRatio = cr.width / cr.height, iRatio = nw / nh;
    let w, h, ox, oy;
    if (iRatio > cRatio) { w = cr.width; h = cr.width / iRatio; ox = 0; oy = (cr.height - h) / 2; }
    else { h = cr.height; w = cr.height * iRatio; oy = 0; ox = (cr.width - w) / 2; }
    return { left: cr.left + ox, top: cr.top + oy, width: w, height: h, containerLeft: cr.left, containerTop: cr.top };
  }

  const FADE_MS = 600; // must match the CSS transition duration on .stagePhoto/#hotspotLayer

  function renderStage() {
    const set = getSet(currentSetId);
    const slot = set.slots[currentSlotIndex];
    caption.textContent = `${set.name} \u2014 ${slot.angle}\u00b0`;

    clearTimeout(pendingHideTimer);
    const token = ++renderToken;

    if (!slot.image) {
      hotspotLayer.innerHTML = "";
      hotspotLayer.classList.remove("visible");
      frontImg.classList.remove("visible", "hidden");
      frontImg.classList.add("hidden");
      backImg.classList.remove("visible");
      backImg.classList.add("hidden");
      return;
    }

    // Load the new photo into the currently-BACK layer, then crossfade:
    // it fades in while the old front layer fades out at the same time -
    // the two swap roles once the transition has had time to finish.
    const incoming = backImg;
    const outgoing = frontImg;

    incoming.classList.remove("hidden");
    // Assign the load handler before swapping .src: right after
    // reassigning .src, .complete can still read true from the PREVIOUS
    // image for a moment in some browsers, which would draw hotspots
    // against stale (or zeroed) natural dimensions if checked the other
    // way round.
    incoming.onload = () => {
      if (token !== renderToken) return; // superseded by a later navigation - don't fight its state
      hotspotLayer.innerHTML = "";
      drawHotspots(slot.image.nextHotspots, incoming);
      hotspotLayer.classList.add("visible");
      incoming.classList.add("visible");
      outgoing.classList.remove("visible");
      pendingHideTimer = setTimeout(() => outgoing.classList.add("hidden"), FADE_MS);
    };
    incoming.src = slot.image.src;

    frontImg = incoming;
    backImg = outgoing;

    preloadNeighbors(set, currentSlotIndex);
  }

  function drawHotspots(hotspots, img) {
    const rect = getPhotoRect(img);
    for (const h of hotspots) {
      if (!h.targetProject && (!h.targetSetId || !getSet(h.targetSetId))) continue;
      const dot = document.createElement("div");
      dot.className = "hotspotDot";
      dot.style.left = (rect.left - rect.containerLeft + h.x * rect.width) + "px";
      dot.style.top = (rect.top - rect.containerTop + h.y * rect.height) + "px";
      const size = (project && project.hotspotSize) || HOTSPOT_SIZE_DEFAULT;
      dot.style.width = dot.style.height = size + "px";
      dot.classList.add("shape-" + ((project && project.hotspotShape) || HOTSPOT_SHAPE_DEFAULT));
      hotspotLayer.appendChild(dot);
    }
  }

  // Leaving this project entirely (a "Naprej" marker targeting a different
  // project by key, e.g. a different apartment unit) is outside what this
  // generic viewer can resolve on its own - it only ever loads one project.
  // Dispatch an event and let the embedding page (which knows its own URL
  // scheme) decide what "project X" means; do nothing if nobody's listening.
  function goToExternalProject(key) {
    document.dispatchEvent(new CustomEvent("panoProjectLink", { detail: { targetProject: key }, bubbles: true, cancelable: true }));
  }

  function preloadNeighbors(set, idx) {
    for (const off of [-1, 1, -2, 2]) {
      const i = (idx + off + set.slotCount) % set.slotCount;
      const img = set.slots[i].image;
      if (img) new Image().src = img.src;
    }
  }

  function step(dir) {
    stepBy(dir, 1);
  }

  function stepBy(dir, n) {
    const set = getSet(currentSetId);
    currentSlotIndex = (currentSlotIndex + dir * n + set.slotCount) % set.slotCount;
    renderStage();
  }

  // Same distance-from-center -> step-count mapping the click handler below
  // uses, factored out so the hover indicator always matches what a click
  // would actually do.
  function stepSizeForDx(dx) {
    const maxDx = 0.5;
    const bandWidth = (maxDx - CENTER_DEADZONE) / CLICK_STEP_MAX;
    return Math.min(CLICK_STEP_MAX, 1 + Math.floor((Math.abs(dx) - CENTER_DEADZONE) / bandWidth));
  }

  function onStageClick(e) {
    const set = getSet(currentSetId);
    const slot = set.slots[currentSlotIndex];
    if (!slot.image) return;

    const rect = getPhotoRect(frontImg);
    const relX = (e.clientX - rect.left) / rect.width;
    const relY = (e.clientY - rect.top) / rect.height;
    if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return; // letterbox bars

    const hit = slot.image.nextHotspots.find((h) => {
      const hx = rect.left + h.x * rect.width, hy = rect.top + h.y * rect.height;
      return Math.hypot(hx - e.clientX, hy - e.clientY) <= HOTSPOT_HIT_RADIUS_PX;
    });
    if (hit && hit.targetProject) {
      goToExternalProject(hit.targetProject);
      return;
    }
    if (hit && hit.targetSetId && getSet(hit.targetSetId)) {
      openSet(hit.targetSetId);
      return;
    }

    const dx = relX - 0.5;
    if (Math.abs(dx) < CENTER_DEADZONE) return;
    stepBy(dx > 0 ? 1 : -1, stepSizeForDx(dx));
  }

  // Shows "+1x"/"-2x"/etc near the cursor, previewing how many slots a click
  // there would step - same distance-from-center math as onStageClick, kept
  // in sync via stepSizeForDx().
  const stepHint = document.createElement("div");
  stepHint.className = "stepHint hidden";
  stageEl.appendChild(stepHint);

  stageEl.addEventListener("mousemove", (e) => {
    const set = getSet(currentSetId);
    const slot = set && set.slots[currentSlotIndex];
    if (!slot || !slot.image) { stepHint.classList.add("hidden"); return; }

    const rect = getPhotoRect(frontImg);
    const relX = (e.clientX - rect.left) / rect.width;
    const relY = (e.clientY - rect.top) / rect.height;
    const dx = relX - 0.5;
    const overHotspot = slot.image.nextHotspots.some((h) => {
      const hx = rect.left + h.x * rect.width, hy = rect.top + h.y * rect.height;
      return Math.hypot(hx - e.clientX, hy - e.clientY) <= HOTSPOT_HIT_RADIUS_PX;
    });
    if (relX < 0 || relX > 1 || relY < 0 || relY > 1 || Math.abs(dx) < CENTER_DEADZONE || overHotspot) {
      stepHint.classList.add("hidden");
      return;
    }
    const n = stepSizeForDx(dx);
    stepHint.textContent = (dx > 0 ? "+" : "\u2212") + n + "x";
    stepHint.style.left = (e.clientX - rect.containerLeft) + "px";
    stepHint.style.top = (e.clientY - rect.containerTop) + "px";
    stepHint.classList.remove("hidden");
  });
  stageEl.addEventListener("mouseleave", () => stepHint.classList.add("hidden"));

  // ---------- Boot ----------

  const params = new URLSearchParams(location.search);
  const dir = params.get("dir");
  if (dir) {
    loadFromFolder(dir).catch((err) => {
      galleryEmpty.textContent = "Napaka pri nalaganju: " + err.message;
      galleryEmpty.classList.remove("hidden");
    });
  }
})();
