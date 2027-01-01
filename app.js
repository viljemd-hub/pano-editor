(() => {
  "use strict";

  // ---------- State ----------
  // A "set" is one physical spot: a ring of angular slots, each holding at
  // most one photo (the direction you'd see looking that way). Clicking the
  // stage photo steps left or right from the current slot — which half you
  // click picks the direction, how far from the centerline picks the step
  // size (1 to 3 slots). "Next" hotspots are manually-targeted links, placed
  // at an exact pixel and pointing at a different set entirely; clicking
  // near one jumps straight to its target set instead of stepping.

  const HOTSPOT_SIZE_DEFAULT = 16; // px, matches the size "Naprej" markers always had before this was configurable
  const HOTSPOT_SHAPE_DEFAULT = "arrow";

  const state = {
    sets: [],
    currentSetId: null,
    currentSlotIndex: 0,
    nextId: 1,
    nextMode: false,
    moveMode: false,
    hotspotSize: HOTSPOT_SIZE_DEFAULT,
    hotspotShape: HOTSPOT_SHAPE_DEFAULT,
  };

  let dragSourceSlotIndex = null;

  const SLOT_DEFAULT = 24;
  const STORAGE_KEY = "pano-editor-project-v2";
  const CENTER_DEADZONE = 0.04; // normalized radius near the crosshair that ignores clicks

  // ---------- Folder mode (File System Access API) ----------
  // When a project folder is chosen, images are real files on disk
  // (set-<id>/a<slot>.<ext>) plus project.json + per-set meta.json, instead
  // of base64 embedded in one JSON blob. localStorage autosave is only used
  // as a fallback when no folder is connected.

  let rootDirHandle = null;
  let pendingPermissionHandle = null;
  let folderMode = false;
  let folderSaveTimer = null;
  // Set only when a project JSON was opened via showOpenFilePicker (not the
  // plain <input type=file> fallback, which never exposes a writable handle).
  let jsonFileHandle = null;

  const IDB_NAME = "pano-editor-fs";
  const IDB_STORE = "handles";

  function idbOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbGet(key) {
    const db = await idbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbSet(key, val) {
    const db = await idbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async function idbDelete(key) {
    const db = await idbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function verifyPermission(handle, mode) {
    const opts = { mode };
    if ((await handle.queryPermission(opts)) === "granted") return true;
    if ((await handle.requestPermission(opts)) === "granted") return true;
    return false;
  }

  function extFromMime(type) {
    if (type === "image/png") return "png";
    if (type === "image/webp") return "webp";
    if (type === "image/gif") return "gif";
    return "jpg";
  }

  async function writeFile(dirHandle, name, blob) {
    const fh = await dirHandle.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(blob);
    await w.close();
  }

  function getSetDirHandle(set, opts) {
    return rootDirHandle.getDirectoryHandle(`set-${set.id}`, opts || {});
  }

  async function saveProjectToFolder() {
    if (!folderMode || !rootDirHandle) return;
    const index = {
      version: 4,
      hotspotSize: state.hotspotSize,
      hotspotShape: state.hotspotShape,
      sets: state.sets.map(s => ({ id: s.id, name: s.name, slotCount: s.slotCount, dir: `set-${s.id}` })),
    };
    await writeFile(rootDirHandle, "project.json", new Blob([JSON.stringify(index, null, 2)], { type: "application/json" }));
    for (const set of state.sets) {
      const setDir = await getSetDirHandle(set, { create: true });
      const meta = {
        name: set.name,
        slotCount: set.slotCount,
        slots: set.slots.map(slot => ({
          angle: slot.angle,
          image: slot.image ? {
            file: slot.image.fileName,
            nextHotspots: slot.image.nextHotspots.map(h => ({ x: h.x, y: h.y, targetSetId: h.targetSetId, targetProject: h.targetProject || null })),
          } : null,
        })),
      };
      await writeFile(setDir, "meta.json", new Blob([JSON.stringify(meta, null, 2)], { type: "application/json" }));
    }
  }

  function scheduleFolderSave() {
    if (!folderMode) return;
    clearTimeout(folderSaveTimer);
    folderSaveTimer = setTimeout(() => {
      saveProjectToFolder()
        .then(() => setStatus("Urejanje shranjeno \u2713"))
        .catch(err => setStatus("Napaka pri shranjevanju v mapo: " + err.message));
    }, 400);
  }

  // Accepts either the current {angle, image} shape or the older
  // {angle, images:[...]} depth-sequence shape (pre-dates removing depth),
  // taking the first real image from the old array so existing on-disk
  // projects aren't silently emptied out.
  function normalizeSlotMeta(slotMeta) {
    if ("image" in slotMeta) return { angle: slotMeta.angle, imageMeta: slotMeta.image };
    const first = (slotMeta.images || []).find(Boolean) || null;
    return { angle: slotMeta.angle, imageMeta: first };
  }

  async function loadProjectFromFolder() {
    let index;
    try {
      const fh = await rootDirHandle.getFileHandle("project.json");
      index = JSON.parse(await (await fh.getFile()).text());
    } catch (err) {
      return false; // empty/new project folder
    }
    const sets = [];
    let maxId = 0;
    for (const entry of (index.sets || [])) {
      const setDir = await rootDirHandle.getDirectoryHandle(entry.dir);
      const meta = JSON.parse(await (await (await setDir.getFileHandle("meta.json")).getFile()).text());
      const slots = [];
      for (const slotMetaRaw of meta.slots) {
        const { angle, imageMeta } = normalizeSlotMeta(slotMetaRaw);
        if (!imageMeta) { slots.push({ angle, image: null }); continue; }
        const file = await (await setDir.getFileHandle(imageMeta.file)).getFile();
        slots.push({ angle, image: { src: URL.createObjectURL(file), fileName: imageMeta.file, nextHotspots: imageMeta.nextHotspots || [] } });
      }
      sets.push({ id: entry.id, name: entry.name, slotCount: entry.slotCount, slots });
      maxId = Math.max(maxId, entry.id);
    }
    state.sets = sets;
    state.nextId = maxId + 1;
    state.currentSetId = sets[0] ? sets[0].id : null;
    state.currentSlotIndex = 0;
    state.hotspotSize = index.hotspotSize || HOTSPOT_SIZE_DEFAULT;
    state.hotspotShape = index.hotspotShape || HOTSPOT_SHAPE_DEFAULT;
    return true;
  }

  async function migrateSetImagesToFolder(set) {
    const setDir = await getSetDirHandle(set, { create: true });
    for (let si = 0; si < set.slots.length; si++) {
      const slot = set.slots[si];
      if (!slot.image || slot.image.fileName) continue;
      const resp = await fetch(slot.image.src);
      const blob = await resp.blob();
      const ext = extFromMime(blob.type);
      const fileName = `a${String(si).padStart(3, "0")}.${ext}`;
      await writeFile(setDir, fileName, blob);
      slot.image.fileName = fileName;
    }
  }

  function updateFolderStatus() {
    const folderStatusEl = document.getElementById("folderStatus");
    const btnPickFolder = document.getElementById("btnPickFolder");
    if (folderMode && rootDirHandle) {
      folderStatusEl.textContent = `Mapa: ${rootDirHandle.name}`;
      btnPickFolder.textContent = "Zamenjaj mapo";
    } else if (pendingPermissionHandle) {
      folderStatusEl.textContent = `Mapa: "${pendingPermissionHandle.name}" \u2014 dostop potreben`;
      btnPickFolder.textContent = "Dovoli dostop do mape";
    } else {
      folderStatusEl.textContent = "Mapa: ni izbrana (slike v JSON)";
      btnPickFolder.textContent = "Izberi/ustvari mapo";
    }
    // Folder mode takes over persistence entirely, so a JSON file handle
    // from an earlier import no longer applies once a folder is connected.
    if (folderMode) jsonFileHandle = null;
    updateJsonFileStatus();
    updateViewerLink();
  }

  // Once the project folder is saved, the editor knows the folder's name
  // (though not its final web path - the File System Access API never
  // exposes that). Guessing "same folder name, next to viewer.html" covers
  // the common case; the field stays editable for anything else, and stops
  // being auto-filled as soon as the user touches it.
  function updateViewerLink() {
    const row = document.getElementById("viewerLinkRow");
    const input = document.getElementById("viewerLinkInput");
    const openLink = document.getElementById("viewerLinkOpen");
    if (!row || !input || !openLink) return;
    if (folderMode && rootDirHandle) {
      row.classList.remove("hidden");
      if (!input.dataset.userEdited) {
        input.value = `${rootDirHandle.name}/`;
      }
      openLink.href = `viewer.html?dir=${encodeURIComponent(input.value)}`;
    } else {
      row.classList.add("hidden");
    }
  }

  async function pickFolder() {
    if (!window.showDirectoryPicker) {
      setStatus("Ta brskalnik ne podpira neposrednega dostopa do map (File System Access API) \u2014 uporabi Export/Import JSON.");
      return;
    }
    try {
      const handle = await window.showDirectoryPicker({ mode: "readwrite" });

      // A folder with other files in it but no project.json is probably the
      // wrong pick (e.g. a set's own image subfolder instead of the project
      // root) - silently treating it as "new empty project" has previously
      // left half-migrated projects behind. Ask first.
      const hasProjectFile = await handle.getFileHandle("project.json").then(() => true, () => false);
      if (!hasProjectFile) {
        let hasOtherEntries = false;
        for await (const _ of handle.values()) { hasOtherEntries = true; break; }
        if (hasOtherEntries) {
          const proceed = confirm(
            `Mapa "${handle.name}" že vsebuje datoteke, a ne project.json - ne izgleda kot prazna/nova projektna mapa.\n\n` +
            `V redu, da tu ustvarim nov projekt? Če si želel povezati obstoječi projekt, prekliči in izberi njegovo glavno (korensko) mapo.`
          );
          if (!proceed) { setStatus("Izbira mape preklicana."); return; }
        }
      }

      await idbSet("rootDir", handle);
      rootDirHandle = handle;
      pendingPermissionHandle = null;
      folderMode = true;
      updateFolderStatus();
      const loaded = await loadProjectFromFolder();
      if (loaded) {
        renderAll();
        setStatus(`Projekt naložen iz mape "${handle.name}" (${state.sets.length} setov).`);
      } else {
        if (state.sets.some(s => s.slots.some(sl => sl.image))) {
          setStatus("Prena\u0161am obstoje\u010de slike v mapo \u2026");
          try {
            await migrateInMemoryImagesToFolder();
          } catch (err) {
            // Don't leave the editor silently "connected" to a folder that
            // only got some (or none) of its images actually written - every
            // save from here on would write a project.json/meta.json
            // referencing images that were never migrated.
            folderMode = false;
            rootDirHandle = null;
            updateFolderStatus();
            setStatus(`Prenos slik v mapo ni uspel (${err.message}) \u2014 mapa NI povezana, projekt ostaja v JSON na\u010dinu (ni\u010d ni izgubljeno). Poskusi znova ali izberi drugo mapo.`);
            return;
          }
        } else if (!state.sets.length) {
          addSet("Set 1");
        }
        await saveProjectToFolder();
        renderAll();
        setStatus(`Nova projektna mapa "${handle.name}" pripravljena (${state.sets.length} setov).`);
      }
    } catch (err) {
      if (err.name !== "AbortError") setStatus("Napaka pri izbiri mape: " + err.message);
    }
  }

  async function migrateInMemoryImagesToFolder() {
    for (const set of state.sets) await migrateSetImagesToFolder(set);
  }

  async function importSetFolder() {
    if (!window.showDirectoryPicker) {
      setStatus("Ta brskalnik ne podpira File System Access API.");
      return;
    }
    try {
      const dir = await window.showDirectoryPicker({ mode: "read" });
      const meta = JSON.parse(await (await (await dir.getFileHandle("meta.json")).getFile()).text());
      const newSet = { id: uid(), name: (meta.name || dir.name) + " (uvo\u017een)", slotCount: meta.slotCount || SLOT_DEFAULT, slots: [] };
      for (const slotMetaRaw of meta.slots) {
        const { angle, imageMeta } = normalizeSlotMeta(slotMetaRaw);
        if (!imageMeta) { newSet.slots.push({ angle, image: null }); continue; }
        const file = await (await dir.getFileHandle(imageMeta.file)).getFile();
        newSet.slots.push({ angle, image: { src: await readFileAsDataURL(file), nextHotspots: imageMeta.nextHotspots || [] } });
      }
      state.sets.push(newSet);
      if (folderMode) {
        setStatus("Kopiram uvo\u017een set v projektno mapo \u2026");
        await migrateSetImagesToFolder(newSet);
        await saveProjectToFolder();
      }
      selectSet(newSet.id);
      setStatus(`Uvo\u017een set "${newSet.name}".`);
    } catch (err) {
      if (err.name !== "AbortError") setStatus("Napaka pri uvozu seta: " + err.message);
    }
  }

  // Picks a folder of already-taken photos (not previously processed by
  // this app) and spreads them evenly across a brand new set, one photo per
  // slot, in filename order - for when the photos already exist on disk
  // instead of being uploaded one direction at a time through the side
  // panel.
  async function bulkImportPhotoFolder() {
    if (!window.showDirectoryPicker) {
      setStatus("Ta brskalnik ne podpira File System Access API.");
      return;
    }
    let dir;
    try {
      dir = await window.showDirectoryPicker({ mode: "read" });
    } catch (err) {
      if (err.name !== "AbortError") setStatus("Napaka pri izbiri mape: " + err.message);
      return;
    }

    const entries = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === "file" && /\.(jpe?g|png|webp|gif|avif)$/i.test(name)) entries.push({ name, handle });
    }
    if (!entries.length) {
      setStatus("V izbrani mapi ni najdenih slik.");
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));

    const n = entries.length;
    setStatus(`Zajemam ${n} slik \u2026`);
    const newSet = { id: uid(), name: dir.name || `Set ${state.sets.length + 1}`, slotCount: n, slots: [] };
    for (let i = 0; i < n; i++) {
      const file = await entries[i].handle.getFile();
      newSet.slots.push({
        angle: Math.round((i * 360) / n),
        image: { src: await readFileAsDataURL(file), nextHotspots: [] },
      });
    }
    state.sets.push(newSet);

    if (folderMode) {
      setStatus(`Kopiram ${n} slik v projektno mapo \u2026`);
      await migrateSetImagesToFolder(newSet);
      await saveProjectToFolder();
    }

    selectSet(newSet.id);
    setStatus(`Zajeta mapa: ustvarjen set "${newSet.name}" z ${n} slikami, po vrstnem redu imen datotek.`);
  }

  // ---------- DOM refs ----------

  const stageEl = document.getElementById("stage");
  const stageImg = document.getElementById("stageImg");
  const hotspotLayer = document.getElementById("hotspotLayer");
  const hotspotSizeInput = document.getElementById("hotspotSizeInput");
  const hotspotShapeInput = document.getElementById("hotspotShapeInput");
  const nextModeBadge = document.getElementById("nextModeBadge");
  const setsBarList = document.getElementById("setsBarList");
  const setNameInput = document.getElementById("setName");
  const posReadout = document.getElementById("posReadout");
  const slotCountInput = document.getElementById("slotCount");
  const hotspotListEl = document.getElementById("hotspotList");
  const statusText = document.getElementById("statusText");
  const imageUploadInput = document.getElementById("imageUploadInput");
  const btnToggleNextMode = document.getElementById("btnToggleNextMode");
  const btnToggleMoveMode = document.getElementById("btnToggleMoveMode");

  function setStatus(t) { statusText.textContent = t; }
  function uid() { return state.nextId++; }

  // ---------- Set / slot helpers ----------

  function makeSlots(n) {
    const slots = [];
    for (let i = 0; i < n; i++) slots.push({ angle: Math.round((i * 360) / n), image: null });
    return slots;
  }

  function addSet(name) {
    const set = {
      id: uid(),
      name: name || `Set ${state.sets.length + 1}`,
      slotCount: SLOT_DEFAULT,
      slots: makeSlots(SLOT_DEFAULT),
    };
    state.sets.push(set);
    selectSet(set.id);
    setStatus(`Dodan "${set.name}".`);
  }

  async function deleteCurrentSet() {
    const set = getCurrentSet();
    if (!set) return;
    state.sets = state.sets.filter(s => s.id !== set.id);
    for (const other of state.sets) {
      for (const slot of other.slots) {
        if (!slot.image) continue;
        slot.image.nextHotspots = slot.image.nextHotspots.filter(h => h.targetSetId !== set.id);
      }
    }
    state.currentSetId = state.sets[0] ? state.sets[0].id : null;
    state.currentSlotIndex = 0;
    setStatus(`Izbrisan "${set.name}".`);
    renderAll();
    if (folderMode && rootDirHandle) {
      try { await rootDirHandle.removeEntry(`set-${set.id}`, { recursive: true }); } catch (err) { /* ignore */ }
      scheduleFolderSave();
    }
  }

  // Flips which physical direction "clicking right" walks - for when photos
  // were taken while turning the opposite way round than the app assumes.
  // Only the in-memory slot->image mapping changes (slot 0's own photo stays
  // put, so the entry view is unaffected); the actual image files on disk
  // never move or get renamed, since meta.json just points them at a
  // different slot index on the next save.
  function reverseSetOrder() {
    const set = getCurrentSet();
    if (!set) return;
    const n = set.slotCount;
    const oldSlots = set.slots;
    set.slots = oldSlots.map((slot, i) => ({
      angle: slot.angle,
      image: oldSlots[i === 0 ? 0 : n - i].image,
    }));
    if (state.currentSlotIndex !== 0) state.currentSlotIndex = n - state.currentSlotIndex;
    setStatus(`Smer seta "${set.name}" obrnjena.`);
    renderAll();
  }

  function getCurrentSet() {
    return state.sets.find(s => s.id === state.currentSetId) || null;
  }

  function getCurrentSlot() {
    const set = getCurrentSet();
    return set ? set.slots[state.currentSlotIndex] : null;
  }

  function getCurrentImage() {
    const slot = getCurrentSlot();
    return slot ? slot.image : null;
  }

  function selectSet(id) {
    state.currentSetId = id;
    state.currentSlotIndex = 0;
    renderAll();
  }

  function hasRealImage(slot) { return !!slot.image; }

  function resizeSlots(set, n) {
    const old = set.slots;
    const fresh = makeSlots(n);
    const claimed = new Set();
    for (const slot of fresh) {
      let best = null, bestIdx = -1, bestDiff = Infinity;
      old.forEach((o, oi) => {
        if (!hasRealImage(o) || claimed.has(oi)) return;
        let diff = Math.abs(o.angle - slot.angle);
        diff = Math.min(diff, 360 - diff);
        if (diff < bestDiff) { bestDiff = diff; best = o; bestIdx = oi; }
      });
      if (best && bestDiff <= (360 / n) / 2) { slot.image = best.image; claimed.add(bestIdx); }
    }
    set.slotCount = n;
    set.slots = fresh;
    state.currentSlotIndex = 0;
  }

  // Which currently-populated slots would end up with no place in a set
  // resized to n slots (so resizeSlots would silently drop their images).
  function findOrphanedSlots(set, n) {
    const newAngles = [];
    for (let i = 0; i < n; i++) newAngles.push(Math.round((i * 360) / n));
    const tolerance = (360 / n) / 2;
    const claimed = new Set();
    for (const angle of newAngles) {
      let bestIdx = -1, bestDiff = Infinity;
      set.slots.forEach((o, oi) => {
        if (!hasRealImage(o) || claimed.has(oi)) return;
        let diff = Math.abs(o.angle - angle);
        diff = Math.min(diff, 360 - diff);
        if (diff < bestDiff) { bestDiff = diff; bestIdx = oi; }
      });
      if (bestIdx !== -1 && bestDiff <= tolerance) claimed.add(bestIdx);
    }
    return set.slots.filter((o, oi) => hasRealImage(o) && !claimed.has(oi)).map(o => o.angle);
  }

  // Shrink the ring to exactly as many slots as are actually populated,
  // re-spacing them evenly (in their existing angular order) instead of
  // asking the user to guess a target count — no risk of orphaning images
  // since it never asks for fewer slots than are in use.
  function compactToUsedSlots(set) {
    const used = set.slots.filter(hasRealImage);
    if (!used.length) { setStatus("Ni \u0161e nobene nalo\u017eene slike za strnitev."); return; }
    const oldCount = set.slotCount;
    const currentStop = set.slots[state.currentSlotIndex];
    const sorted = used.slice().sort((a, b) => a.angle - b.angle);
    const k = sorted.length;
    const fresh = [];
    let newCurrentIndex = 0;
    sorted.forEach((stop, i) => {
      const angle = Math.round((i * 360) / k);
      fresh.push({ angle, image: stop.image });
      if (stop === currentStop) newCurrentIndex = i;
    });
    set.slotCount = k;
    set.slots = fresh;
    state.currentSlotIndex = newCurrentIndex;
    setStatus(`Trak strnjen na ${k} smeri (od prej ${oldCount}).`);
  }

  // Rotates the ring so the currently viewed slot becomes 0° / array index 0
  // — the slot a viewer lands on first when it enters this set — without
  // moving any image's neighbors (the ring itself just gets relabeled).
  function setEntryDirection(set) {
    const n = set.slots.length;
    if (!n || state.currentSlotIndex === 0) {
      setStatus("Ta smer je \u017ee za\u010detna (0\u00b0).");
      return;
    }
    const offset = state.currentSlotIndex;
    const rotated = [];
    for (let i = 0; i < n; i++) {
      const src = set.slots[(offset + i) % n];
      rotated.push({ angle: Math.round((i * 360) / n), image: src.image });
    }
    set.slots = rotated;
    state.currentSlotIndex = 0;
    setStatus("Za\u010detna smer (0\u00b0) nastavljena \u2014 ta slika se bo naprej nalo\u017eila prva.");
  }

  // ---------- Stage geometry ----------
  // The displayed photo is letterboxed (object-fit: contain) inside #stage;
  // this maps between screen pixels and the photo's own 0..1 content rect,
  // which is what the click-to-step math and stored hotspots must use.

  function getPhotoRect() {
    const cr = stageEl.getBoundingClientRect();
    const nw = stageImg.naturalWidth || 1, nh = stageImg.naturalHeight || 1;
    const cRatio = cr.width / cr.height, iRatio = nw / nh;
    let w, h, ox, oy;
    if (iRatio > cRatio) { w = cr.width; h = cr.width / iRatio; ox = 0; oy = (cr.height - h) / 2; }
    else { h = cr.height; w = cr.height * iRatio; oy = 0; ox = (cr.width - w) / 2; }
    return { left: cr.left + ox, top: cr.top + oy, width: w, height: h, containerLeft: cr.left, containerTop: cr.top };
  }

  // ---------- Rendering ----------

  function renderAll() {
    renderSetsBar();
    renderSidePanel();
    renderStage();
    hotspotSizeInput.value = state.hotspotSize;
    hotspotShapeInput.value = state.hotspotShape;
  }

  // ---------- Persistence (localStorage autosave) ----------

  function serializeProject() {
    return {
      version: 4,
      hotspotSize: state.hotspotSize,
      hotspotShape: state.hotspotShape,
      sets: state.sets.map(s => ({
        id: s.id, name: s.name, slotCount: s.slotCount,
        slots: s.slots.map(slot => ({
          angle: slot.angle,
          image: slot.image ? {
            src: slot.image.src,
            nextHotspots: slot.image.nextHotspots.map(h => ({ x: h.x, y: h.y, targetSetId: h.targetSetId, targetProject: h.targetProject || null })),
          } : null,
        })),
      })),
    };
  }

  function loadProject(data) {
    state.hotspotSize = data.hotspotSize || HOTSPOT_SIZE_DEFAULT;
    state.hotspotShape = data.hotspotShape || HOTSPOT_SHAPE_DEFAULT;
    state.sets = (data.sets || []).map(s => ({
      id: s.id, name: s.name, slotCount: s.slotCount,
      slots: s.slots.map(slotRaw => {
        const { angle, imageMeta } = normalizeSlotMeta(slotRaw);
        return { angle, image: imageMeta ? { src: imageMeta.src, nextHotspots: imageMeta.nextHotspots || [] } : null };
      }),
    }));
    let maxId = 0;
    for (const s of state.sets) maxId = Math.max(maxId, s.id);
    state.nextId = maxId + 1;
    state.currentSetId = state.sets[0] ? state.sets[0].id : null;
    state.currentSlotIndex = 0;
  }

  let saveWarned = false;
  function saveToLocalStorage() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(serializeProject()));
    } catch (err) {
      if (!saveWarned) {
        saveWarned = true;
        setStatus("Opozorilo: avtomatsko shranjevanje ni uspelo (localStorage poln) \u2014 uporabi Export.");
      }
    }
  }

  function loadFromLocalStorage() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.sets) || data.sets.length === 0) return false;
      loadProject(data);
      return true;
    } catch (err) {
      return false;
    }
  }

  function renderSetsBar() {
    setsBarList.innerHTML = "";
    for (const set of state.sets) {
      const chip = document.createElement("div");
      chip.className = "setChip" + (set.id === state.currentSetId ? " active" : "");

      const firstImg = set.slots.find(hasRealImage);
      if (firstImg) {
        const img = document.createElement("img");
        img.src = firstImg.image.src;
        chip.appendChild(img);
      } else {
        const ph = document.createElement("div");
        ph.className = "emptyThumb";
        chip.appendChild(ph);
      }

      const label = document.createElement("span");
      label.textContent = set.name;
      chip.appendChild(label);

      chip.addEventListener("click", () => selectSet(set.id));
      setsBarList.appendChild(chip);
    }
  }

  function renderSidePanel() {
    const set = getCurrentSet();
    const slot = getCurrentSlot();
    const img = getCurrentImage();

    setNameInput.value = set ? set.name : "";
    setNameInput.disabled = !set;
    slotCountInput.value = set ? set.slotCount : SLOT_DEFAULT;
    slotCountInput.disabled = !set;

    posReadout.textContent = (!set || !slot) ? "—" : `Smer: ${slot.angle}\u00b0`;

    renderHotspotList(img);
  }

  function renderHotspotList(img) {
    hotspotListEl.innerHTML = "";
    if (!img || !img.nextHotspots.length) {
      hotspotListEl.textContent = "Ni jih.";
      hotspotListEl.classList.add("hint", "small");
      return;
    }
    hotspotListEl.classList.remove("hint", "small");

    for (const h of img.nextHotspots) {
      const row = document.createElement("div");
      row.className = "hotspotRow";

      const select = document.createElement("select");
      const noneOpt = document.createElement("option");
      noneOpt.value = "";
      noneOpt.textContent = "(izberi cilj)";
      select.appendChild(noneOpt);
      for (const s of state.sets) {
        if (s.id === state.currentSetId) continue;
        const opt = document.createElement("option");
        opt.value = s.id;
        opt.textContent = s.name;
        if (h.targetSetId === s.id) opt.selected = true;
        select.appendChild(opt);
      }
      const externalOpt = document.createElement("option");
      externalOpt.value = "__external__";
      externalOpt.textContent = "\u2192 drug projekt \u2026";
      if (h.targetProject) externalOpt.selected = true;
      select.appendChild(externalOpt);

      const externalInput = document.createElement("input");
      externalInput.type = "text";
      externalInput.size = 10;
      externalInput.placeholder = "klju\u010d projekta";
      externalInput.value = h.targetProject || "";
      externalInput.classList.toggle("hidden", !h.targetProject);
      externalInput.title = "Isti klju\u010d, kot ga tvoja stran uporablja v ?set=... (npr. A1, property)";
      externalInput.addEventListener("input", () => {
        h.targetProject = externalInput.value.trim() || null;
        renderStage();
      });

      select.addEventListener("change", () => {
        if (select.value === "__external__") {
          h.targetSetId = null;
          externalInput.classList.remove("hidden");
          externalInput.focus();
        } else {
          h.targetProject = null;
          externalInput.classList.add("hidden");
          h.targetSetId = select.value ? parseInt(select.value) : null;
        }
        renderStage();
      });
      row.appendChild(select);
      row.appendChild(externalInput);

      const del = document.createElement("button");
      del.textContent = "\u2715";
      del.addEventListener("click", () => {
        img.nextHotspots = img.nextHotspots.filter(x => x !== h);
        renderHotspotList(img);
        renderStage();
      });
      row.appendChild(del);

      hotspotListEl.appendChild(row);
    }
  }

  let stageRenderToken = 0;

  function renderStage() {
    if (folderMode) scheduleFolderSave(); else saveToLocalStorage();
    const img = getCurrentImage();
    hotspotLayer.innerHTML = "";
    renderAngleFilm();
    const token = ++stageRenderToken;

    if (!img || !img.src) {
      stageImg.classList.add("hidden");
      stageEl.classList.add("empty");
      return;
    }
    stageEl.classList.remove("empty");
    stageImg.classList.remove("hidden");
    stageImg.src = img.src;

    const draw = () => {
      if (token !== stageRenderToken) return; // a later set/slot switch already moved on - don't draw this one's stale hotspots
      const rect = getPhotoRect();
      for (const h of img.nextHotspots) {
        const dot = document.createElement("div");
        dot.className = "hotspotDot";
        dot.style.left = (rect.left - rect.containerLeft + h.x * rect.width) + "px";
        dot.style.top = (rect.top - rect.containerTop + h.y * rect.height) + "px";
        dot.style.width = dot.style.height = state.hotspotSize + "px";
        dot.classList.add("shape-" + state.hotspotShape);
        const targetSet = state.sets.find(s => s.id === h.targetSetId);
        if (h.targetProject) {
          dot.title = `Naprej \u2192 projekt "${h.targetProject}"`;
          dot.style.background = "#5bc8ff";
        } else {
          dot.title = targetSet ? `Naprej \u2192 ${targetSet.name}` : "Naprej (ni izbran cilj)";
          if (!targetSet) dot.style.background = "#ff9d3b";
        }
        hotspotLayer.appendChild(dot);
      }
    };

    if (stageImg.complete) draw(); else stageImg.onload = draw;
  }

  function renderAngleFilm() {
    const track = document.getElementById("angleFilmTrack");
    track.innerHTML = "";
    const set = getCurrentSet();
    if (!set) return;

    set.slots.forEach((slot, idx) => {
      const item = document.createElement("div");
      item.className = "filmItem" + (idx === state.currentSlotIndex ? " active" : "");

      if (slot.image) {
        const img = document.createElement("img");
        img.src = slot.image.src;
        item.appendChild(img);
      } else {
        const ph = document.createElement("div");
        ph.className = "emptyThumbSmall";
        item.appendChild(ph);
      }

      const label = document.createElement("div");
      label.className = "idx";
      label.textContent = slot.angle + "\u00b0";
      item.appendChild(label);

      item.addEventListener("click", () => {
        state.currentSlotIndex = idx;
        renderSidePanel();
        renderStage();
      });

      if (slot.image) {
        item.draggable = true;
        item.addEventListener("dragstart", (e) => {
          dragSourceSlotIndex = idx;
          e.dataTransfer.effectAllowed = "move";
          try { e.dataTransfer.setData("text/plain", String(idx)); } catch (err) { /* ignore */ }
          item.classList.add("dragging");
        });
        item.addEventListener("dragend", () => {
          item.classList.remove("dragging");
          dragSourceSlotIndex = null;
        });
      }

      item.addEventListener("dragover", (e) => {
        if (dragSourceSlotIndex === null || dragSourceSlotIndex === idx) return;
        e.preventDefault();
        item.classList.add("dragOver");
      });
      item.addEventListener("dragleave", () => item.classList.remove("dragOver"));
      item.addEventListener("drop", (e) => {
        e.preventDefault();
        item.classList.remove("dragOver");
        if (dragSourceSlotIndex === null || dragSourceSlotIndex === idx) return;
        swapImageBetweenSlots(set, dragSourceSlotIndex, idx);
        state.currentSlotIndex = idx;
        dragSourceSlotIndex = null;
        setStatus(`Slika premaknjena na ${slot.angle}\u00b0.`);
        renderSetsBar();
        renderSidePanel();
        renderStage();
      });

      track.appendChild(item);
    });

    const flipItem = document.createElement("button");
    flipItem.className = "filmItem filmFlip";
    flipItem.type = "button";
    flipItem.title = "Obrni smer seta — če klik v desno obrača narobe (fotografiral si v nasprotno smer)";
    flipItem.textContent = "\u21c4"; // ⇄
    flipItem.addEventListener("click", reverseSetOrder);
    track.appendChild(flipItem);

    const active = track.querySelector(".filmItem.active");
    if (active) active.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  }

  // ---------- Navigation ----------

  function swapImageBetweenSlots(set, srcSlotIdx, dstSlotIdx) {
    const srcSlot = set.slots[srcSlotIdx];
    const dstSlot = set.slots[dstSlotIdx];
    const tmp = srcSlot.image;
    srcSlot.image = dstSlot.image;
    dstSlot.image = tmp;
  }

  function stepAngle(dir) {
    const set = getCurrentSet();
    if (!set) return;
    const newIdx = (state.currentSlotIndex + dir + set.slotCount) % set.slotCount;

    if (state.moveMode) {
      const img = getCurrentImage();
      if (!img) { setStatus("Ni slike na trenutni poziciji za premik."); return; }
      swapImageBetweenSlots(set, state.currentSlotIndex, newIdx);
      state.currentSlotIndex = newIdx;
      setStatus(`Slika premaknjena na ${set.slots[newIdx].angle}\u00b0.`);
      renderSetsBar();
      renderSidePanel();
      renderStage();
      return;
    }

    state.currentSlotIndex = newIdx;
    renderSidePanel();
    renderStage();
  }

  // Click position steps RELATIVE to the current slot, left or right: which
  // half of the photo you click picks the direction, and how far from the
  // vertical centerline you click (in thirds) picks the step size — 1 slot
  // near the middle, up to 3 slots near the edge. A small deadzone right at
  // the crosshair ignores clicks too close to the center to mean "left" or
  // "right" at all. Vertical position plays no part in this.
  const CLICK_STEP_MAX = 3;

  function navigateByClick(relX) {
    const set = getCurrentSet();
    if (!set) return;

    const dx = relX - 0.5;
    if (Math.abs(dx) < CENTER_DEADZONE) return;

    const maxDx = 0.5;
    const bandWidth = (maxDx - CENTER_DEADZONE) / CLICK_STEP_MAX;
    const step = Math.min(CLICK_STEP_MAX, 1 + Math.floor((Math.abs(dx) - CENTER_DEADZONE) / bandWidth));
    const dir = dx > 0 ? 1 : -1;

    state.currentSlotIndex = (state.currentSlotIndex + dir * step + set.slotCount) % set.slotCount;
    renderSidePanel();
    renderStage();
  }

  // ---------- Image upload ----------

  function readFileAsDataURL(file) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(file);
    });
  }

  async function uploadToCurrentPosition(file) {
    const set = getCurrentSet();
    const slot = getCurrentSlot();
    if (!slot || !set) return;

    if (folderMode) {
      const ext = extFromMime(file.type);
      const fileName = `a${String(state.currentSlotIndex).padStart(3, "0")}.${ext}`;
      try {
        const setDir = await getSetDirHandle(set, { create: true });
        await writeFile(setDir, fileName, file);
        slot.image = { src: URL.createObjectURL(file), fileName, nextHotspots: [] };
      } catch (err) {
        setStatus("Napaka pri pisanju datoteke: " + err.message);
        return;
      }
    } else {
      const src = await readFileAsDataURL(file);
      slot.image = { src, nextHotspots: [] };
    }

    setStatus(`Slika nalo\u017eena (${slot.angle}\u00b0).`);
    renderSetsBar();
    renderSidePanel();
    renderStage();
  }

  // ---------- Event wiring ----------

  document.getElementById("btnAddSet").addEventListener("click", () => addSet());
  document.getElementById("btnDeleteSet").addEventListener("click", deleteCurrentSet);

  document.getElementById("viewerLinkInput").addEventListener("input", (e) => {
    e.target.dataset.userEdited = "1";
    document.getElementById("viewerLinkOpen").href = `viewer.html?dir=${encodeURIComponent(e.target.value)}`;
  });
  document.getElementById("btnCopyViewerLink").addEventListener("click", async () => {
    const value = document.getElementById("viewerLinkInput").value;
    const url = new URL(`viewer.html?dir=${encodeURIComponent(value)}`, location.href).href;
    try {
      await navigator.clipboard.writeText(url);
      setStatus("Povezava do ogleda kopirana v odložišče.");
    } catch (err) {
      setStatus("Kopiranje ni uspelo - povezava: " + url);
    }
  });

  // deploy_pano.py command builder - purely local convenience, no execution:
  // the three fields persist per-browser so you don't have to retype the
  // script's own path / your local project path / remote destination every
  // session, and so the command works from any terminal directory.
  const deployScriptInput = document.getElementById("deployScriptInput");
  const deploySrcInput = document.getElementById("deploySrcInput");
  const deployDestInput = document.getElementById("deployDestInput");
  deployScriptInput.value = localStorage.getItem("panoDeployScript") || "";
  deploySrcInput.value = localStorage.getItem("panoDeploySrc") || "";
  deployDestInput.value = localStorage.getItem("panoDeployDest") || "";
  deployScriptInput.addEventListener("input", () => localStorage.setItem("panoDeployScript", deployScriptInput.value));
  deploySrcInput.addEventListener("input", () => localStorage.setItem("panoDeploySrc", deploySrcInput.value));
  deployDestInput.addEventListener("input", () => localStorage.setItem("panoDeployDest", deployDestInput.value));

  document.getElementById("btnShowDeployCmd").addEventListener("click", () => {
    const script = deployScriptInput.value.trim() || "deploy_pano.py";
    const src = deploySrcInput.value.trim();
    const dest = deployDestInput.value.trim();
    const row = document.getElementById("deployCmdRow");
    const textEl = document.getElementById("deployCmdText");
    if (!src || !dest) {
      setStatus("Vpiši najprej pot do projektne mape in cilj (uporabnik@strežnik:/pot/).");
      return;
    }
    textEl.textContent = `python3 ${script} ${src} ${dest}`;
    row.classList.remove("hidden");
  });
  document.getElementById("btnCopyDeployCmd").addEventListener("click", async () => {
    const cmd = document.getElementById("deployCmdText").textContent;
    try {
      await navigator.clipboard.writeText(cmd);
      setStatus("Ukaz kopiran v odložišče - prilepi ga v terminal na GN7.");
    } catch (err) {
      setStatus("Kopiranje ni uspelo - ukaz: " + cmd);
    }
  });

  document.getElementById("btnPickFolder").addEventListener("click", async () => {
    if (pendingPermissionHandle) {
      const handle = pendingPermissionHandle;
      const granted = await verifyPermission(handle, "readwrite");
      if (granted) {
        rootDirHandle = handle;
        pendingPermissionHandle = null;
        folderMode = true;
        updateFolderStatus();
        const loaded = await loadProjectFromFolder();
        if (!loaded) { addSet("Set 1"); await saveProjectToFolder(); }
        renderAll();
        setStatus(`Povezano z mapo "${rootDirHandle.name}" (${state.sets.length} setov).`);
      } else {
        setStatus("Dostop do mape zavrnjen.");
      }
      return;
    }
    await pickFolder();
  });

  // Starts a brand new project in memory: disconnects the current folder
  // (its files on disk are untouched - this only forgets the editor's own
  // reference to it) and clears any JSON-mode autosave, so the next load
  // won't silently reconnect to what you just left.
  async function newProject() {
    if (!confirm("Počisti trenutno urejanje in začni prazen projekt?\n\nPovezava s trenutno mapo bo prekinjena (datoteke na disku ostanejo nedotaknjene), shranjevanje v brskalniku (JSON način) pa bo izbrisano.")) {
      return;
    }
    await idbDelete("rootDir");
    rootDirHandle = null;
    pendingPermissionHandle = null;
    folderMode = false;
    jsonFileHandle = null;
    localStorage.removeItem(STORAGE_KEY);
    state.sets = [];
    state.currentSetId = null;
    state.currentSlotIndex = 0;
    state.nextId = 1;
    state.hotspotSize = HOTSPOT_SIZE_DEFAULT;
    state.hotspotShape = HOTSPOT_SHAPE_DEFAULT;
    updateFolderStatus();
    addSet("Set 1");
    renderAll();
    setStatus("Nov prazen projekt. Naloži prvo sliko, ali poveži/ustvari mapo.");
  }
  document.getElementById("btnNewProject").addEventListener("click", newProject);
  document.getElementById("btnHelp").addEventListener("click", () => {
    document.getElementById("helpOverlay").classList.remove("hidden");
  });
  document.getElementById("btnHelpClose").addEventListener("click", () => {
    document.getElementById("helpOverlay").classList.add("hidden");
  });
  document.getElementById("helpOverlay").addEventListener("click", (e) => {
    if (e.target.id === "helpOverlay") e.target.classList.add("hidden");
  });
  hotspotSizeInput.addEventListener("input", () => {
    const n = parseInt(hotspotSizeInput.value, 10);
    if (!n || n < 10 || n > 48) return;
    state.hotspotSize = n;
    renderStage();
  });
  hotspotShapeInput.addEventListener("change", () => {
    state.hotspotShape = hotspotShapeInput.value;
    renderStage();
  });

  document.getElementById("btnImportSetFolder").addEventListener("click", importSetFolder);
  document.getElementById("btnBulkImportFolder").addEventListener("click", bulkImportPhotoFolder);
  document.getElementById("btnAngleLeft").addEventListener("click", () => stepAngle(-1));
  document.getElementById("btnAngleRight").addEventListener("click", () => stepAngle(1));

  document.getElementById("btnDeleteImage").addEventListener("click", async () => {
    const set = getCurrentSet();
    const slot = getCurrentSlot();
    if (!slot || !slot.image) return;
    const removed = slot.image;
    slot.image = null;
    if (folderMode && removed.fileName && set) {
      try {
        const setDir = await getSetDirHandle(set);
        await setDir.removeEntry(removed.fileName);
      } catch (err) { /* file already gone, ignore */ }
    }
    renderSetsBar();
    renderSidePanel();
    renderStage();
  });

  imageUploadInput.addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (file) uploadToCurrentPosition(file);
    e.target.value = "";
  });

  btnToggleNextMode.addEventListener("click", () => {
    state.nextMode = !state.nextMode;
    btnToggleNextMode.classList.toggle("armed", state.nextMode);
    nextModeBadge.classList.toggle("hidden", !state.nextMode);
  });

  btnToggleMoveMode.addEventListener("click", () => {
    state.moveMode = !state.moveMode;
    btnToggleMoveMode.classList.toggle("armed", state.moveMode);
    setStatus(state.moveMode
      ? "Na\u010din premika slike: pu\u0161\u010dici smeri zdaj premikata trenutno sliko na novo pozicijo."
      : "Premikanje slike izklopljeno.");
  });

  document.getElementById("btnSetEntryDirection").addEventListener("click", () => {
    const set = getCurrentSet();
    if (!set) return;
    setEntryDirection(set);
    renderSetsBar();
    renderSidePanel();
    renderStage();
  });

  setNameInput.addEventListener("input", () => {
    const set = getCurrentSet();
    if (!set) return;
    set.name = setNameInput.value;
    renderSetsBar();
  });

  slotCountInput.addEventListener("change", () => {
    const set = getCurrentSet();
    if (!set) return;
    const n = Math.max(4, Math.min(72, parseInt(slotCountInput.value) || SLOT_DEFAULT));
    const orphaned = findOrphanedSlots(set, n);
    if (orphaned.length) {
      slotCountInput.value = set.slotCount;
      setStatus(`Sprememba preklicana: ${orphaned.length} slik (${orphaned.map(a => a + "\u00b0").join(", ")}) bi pri ${n} smereh ostalo brez mesta. Najprej jih pribli\u017eaj drugim z "Premik slike", ali izberi ve\u010dje \u0161tevilo smeri.`);
      return;
    }
    resizeSlots(set, n);
    slotCountInput.value = n;
    renderSidePanel();
    renderStage();
  });

  document.getElementById("btnCompactSlots").addEventListener("click", () => {
    const set = getCurrentSet();
    if (!set) return;
    compactToUsedSlots(set);
    slotCountInput.value = set.slotCount;
    renderSetsBar();
    renderSidePanel();
    renderStage();
  });

  const HOTSPOT_HIT_RADIUS_PX = 13; // fixed screen radius, not normalized - matches viewer.js

  function findHotspotIndexNear(hotspots, rect, clientX, clientY) {
    return hotspots.findIndex(h => {
      const hx = rect.left + h.x * rect.width, hy = rect.top + h.y * rect.height;
      return Math.hypot(hx - clientX, hy - clientY) <= HOTSPOT_HIT_RADIUS_PX;
    });
  }

  stageEl.addEventListener("click", (e) => {
    const img = getCurrentImage();
    const rect = getPhotoRect();
    const relX = (e.clientX - rect.left) / rect.width;
    const relY = (e.clientY - rect.top) / rect.height;

    if (!img || !img.src) {
      imageUploadInput.click();
      return;
    }
    if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return; // clicked letterbox bars

    if (state.nextMode) {
      // Clicking near an EXISTING marker removes it instead of stacking a
      // duplicate on top - without this, repeatedly clicking the same spot
      // (e.g. trying to "delete" it this way) silently piles up overlapping
      // hotspots that only the sidebar list reveals as separate entries.
      const hitIdx = findHotspotIndexNear(img.nextHotspots, rect, e.clientX, e.clientY);
      if (hitIdx >= 0) {
        img.nextHotspots.splice(hitIdx, 1);
        renderSidePanel();
        renderStage();
        setStatus("\"Naprej\" marker odstranjen.");
      } else {
        img.nextHotspots.push({ x: relX, y: relY, targetSetId: null, targetProject: null });
        renderSidePanel();
        renderStage();
        setStatus("Dodan \"Naprej\" marker \u2014 izberi cilj v stranski plo\u0161\u010di.");
      }
      return;
    }

    const hitIdx = findHotspotIndexNear(img.nextHotspots, rect, e.clientX, e.clientY);
    const hit = hitIdx >= 0 ? img.nextHotspots[hitIdx] : null;
    if (hit && hit.targetProject) {
      setStatus(`Prehod \u2192 zunanji projekt "${hit.targetProject}" (na voljo v viewerju, ne v editorju).`);
      return;
    }
    const targetSet = hit && state.sets.find(s => s.id === hit.targetSetId);
    if (targetSet) {
      selectSet(targetSet.id);
      setStatus(`Prehod \u2192 "${targetSet.name}".`);
      return;
    }

    navigateByClick(relX);
  });

  window.addEventListener("resize", renderStage);

  // ---------- Export / Import ----------

  // In folder mode slot.image.src is a blob: URL - valid only in this tab,
  // for this page load. Exporting it as-is would silently produce a JSON
  // file whose images are already dead by the time anyone re-opens it
  // (confirmed: that's exactly what happened testing this against viewer.js
  // import). Resolve every blob: URL to a real embedded data URL first.
  async function blobUrlToDataUrl(blobUrl) {
    const res = await fetch(blobUrl);
    const blob = await res.blob();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  async function buildExportPayload() {
    const payload = serializeProject();
    for (const set of payload.sets) {
      for (const slot of set.slots) {
        if (slot.image && slot.image.src && slot.image.src.startsWith("blob:")) {
          slot.image.src = await blobUrlToDataUrl(slot.image.src);
        }
      }
    }
    return payload;
  }

  document.getElementById("btnExport").addEventListener("click", async () => {
    setStatus("Pripravljam izvoz \u2026");
    const payload = await buildExportPayload();
    const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "pano-project.json";
    a.click();
    URL.revokeObjectURL(url);
    setStatus(`Export: ${state.sets.length} setov.`);
  });

  function updateJsonFileStatus() {
    const btn = document.getElementById("btnSaveJson");
    if (!btn) return;
    if (!folderMode && jsonFileHandle) {
      btn.classList.remove("hidden");
      btn.textContent = `Shrani (${jsonFileHandle.name})`;
    } else {
      btn.classList.add("hidden");
    }
  }

  document.getElementById("importInput").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        jsonFileHandle = null;
        loadProject(data);
        renderAll();
        updateJsonFileStatus();
        setStatus(`Import: ${state.sets.length} setov.`);
      } catch (err) {
        setStatus("Napaka pri uvozu: " + err.message);
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  });

  // Where supported, open the JSON through the File System Access API
  // instead of the plain <input type=file> picker, so the handle it returns
  // can later be written straight back to by "Shrani" - same file, same
  // place, no save-as dialog. Browsers without the API (e.g. Firefox,
  // Safari) fall through to the hidden input above, where "Shrani" stays
  // unavailable and Export remains the only way out.
  if (window.showOpenFilePicker) {
    document.getElementById("importJsonLabel").addEventListener("click", async (e) => {
      e.preventDefault();
      try {
        const [handle] = await window.showOpenFilePicker({
          types: [{ description: "Pano Editor projekt (JSON)", accept: { "application/json": [".json"] } }],
        });
        const file = await handle.getFile();
        const data = JSON.parse(await file.text());
        jsonFileHandle = handle;
        loadProject(data);
        renderAll();
        updateJsonFileStatus();
        setStatus(`Import: ${state.sets.length} setov iz "${handle.name}".`);
      } catch (err) {
        if (err.name !== "AbortError") setStatus("Napaka pri uvozu: " + err.message);
      }
    });
  }

  document.getElementById("btnSaveJson").addEventListener("click", async () => {
    if (!jsonFileHandle) return;
    try {
      if (!(await verifyPermission(jsonFileHandle, "readwrite"))) {
        setStatus("Dostop za pisanje v datoteko ni dovoljen.");
        return;
      }
      setStatus("Shranjujem \u2026");
      const payload = await buildExportPayload();
      const writable = await jsonFileHandle.createWritable();
      await writable.write(JSON.stringify(payload));
      await writable.close();
      setStatus(`Shranjeno v "${jsonFileHandle.name}".`);
    } catch (err) {
      setStatus("Napaka pri shranjevanju: " + err.message);
    }
  });

  // ---------- Init ----------

  async function init() {
    if (window.showDirectoryPicker) {
      try {
        const handle = await idbGet("rootDir");
        if (handle) {
          const granted = await verifyPermission(handle, "readwrite");
          if (granted) {
            rootDirHandle = handle;
            folderMode = true;
            updateFolderStatus();
            const loaded = await loadProjectFromFolder();
            if (!loaded) { addSet("Set 1"); await saveProjectToFolder(); }
            renderAll();
            setStatus(`Projekt nalo\u017een iz mape "${handle.name}" (${state.sets.length} setov).`);
            return;
          } else {
            pendingPermissionHandle = handle;
            updateFolderStatus();
            setStatus(`Dovoli dostop do prej izbrane mape "${handle.name}" (gumb zgoraj), ali izberi novo.`);
            return;
          }
        }
      } catch (err) { /* fall through to localStorage */ }
    }
    updateFolderStatus();
    if (loadFromLocalStorage()) {
      renderAll();
      setStatus(`Obnovljeno iz avtomatskega shranjevanja (${state.sets.length} setov).`);
    } else {
      addSet("Set 1");
      setStatus('Pripravljeno. Naloži prvo sliko (klikni na platno).');
    }
  }

  init();
})();
