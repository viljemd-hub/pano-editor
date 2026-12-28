(() => {
  "use strict";

  // ---------- State ----------
  // A "set" is one physical spot: a ring of angular slots, each holding an
  // ordered depth sequence of photos (walking further in that bearing).
  // Clicking the stage photo resolves (angle -> slot, distance -> depth)
  // automatically. "Next" hotspots are the only manually-targeted links,
  // placed at an exact pixel and pointing at a different set entirely.

  const state = {
    sets: [],
    currentSetId: null,
    currentSlotIndex: 0,
    currentImageIndex: 0,
    nextId: 1,
    nextMode: false,
    moveMode: false,
  };

  let dragSourceSlotIndex = null;
  let dragSourceDepthIndex = null;

  const SLOT_DEFAULT = 24;
  const STORAGE_KEY = "pano-editor-project-v2";

  // ---------- Folder mode (File System Access API) ----------
  // When a project folder is chosen, images are real files on disk
  // (set-<id>/a<slot>_d<depth>.<ext>) plus project.json + per-set meta.json,
  // instead of base64 embedded in one JSON blob. localStorage autosave is
  // only used as a fallback when no folder is connected.

  let rootDirHandle = null;
  let pendingPermissionHandle = null;
  let folderMode = false;
  let folderSaveTimer = null;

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
      version: 3,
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
          images: slot.images.map(img => img ? {
            file: img.fileName,
            nextHotspots: img.nextHotspots.map(h => ({ x: h.x, y: h.y, targetSetId: h.targetSetId })),
          } : null),
        })),
      };
      await writeFile(setDir, "meta.json", new Blob([JSON.stringify(meta, null, 2)], { type: "application/json" }));
    }
  }

  function scheduleFolderSave() {
    if (!folderMode) return;
    clearTimeout(folderSaveTimer);
    folderSaveTimer = setTimeout(() => {
      saveProjectToFolder().catch(err => setStatus("Napaka pri shranjevanju v mapo: " + err.message));
    }, 400);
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
      for (const slotMeta of meta.slots) {
        const images = [];
        for (const imgMeta of slotMeta.images) {
          if (!imgMeta) { images.push(null); continue; }
          const file = await (await setDir.getFileHandle(imgMeta.file)).getFile();
          images.push({ src: URL.createObjectURL(file), fileName: imgMeta.file, nextHotspots: imgMeta.nextHotspots || [] });
        }
        slots.push({ angle: slotMeta.angle, images });
      }
      sets.push({ id: entry.id, name: entry.name, slotCount: entry.slotCount, slots });
      maxId = Math.max(maxId, entry.id);
    }
    state.sets = sets;
    state.nextId = maxId + 1;
    state.currentSetId = sets[0] ? sets[0].id : null;
    state.currentSlotIndex = 0;
    state.currentImageIndex = 0;
    return true;
  }

  async function migrateSetImagesToFolder(set) {
    const setDir = await getSetDirHandle(set, { create: true });
    for (let si = 0; si < set.slots.length; si++) {
      const slot = set.slots[si];
      for (let di = 0; di < slot.images.length; di++) {
        const img = slot.images[di];
        if (!img || img.fileName) continue;
        const resp = await fetch(img.src);
        const blob = await resp.blob();
        const ext = extFromMime(blob.type);
        const fileName = `a${String(si).padStart(3, "0")}_d${di}.${ext}`;
        await writeFile(setDir, fileName, blob);
        img.fileName = fileName;
      }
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
  }

  async function pickFolder() {
    if (!window.showDirectoryPicker) {
      setStatus("Ta brskalnik ne podpira neposrednega dostopa do map (File System Access API) \u2014 uporabi Export/Import JSON.");
      return;
    }
    try {
      const handle = await window.showDirectoryPicker({ mode: "readwrite" });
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
        if (state.sets.some(s => s.slots.some(sl => sl.images.some(i => i)))) {
          setStatus("Prena\u0161am obstoje\u010de slike v mapo \u2026");
          await migrateInMemoryImagesToFolder();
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
      for (const slotMeta of meta.slots) {
        const images = [];
        for (const imgMeta of slotMeta.images) {
          if (!imgMeta) { images.push(null); continue; }
          const file = await (await dir.getFileHandle(imgMeta.file)).getFile();
          images.push({ src: await readFileAsDataURL(file), nextHotspots: imgMeta.nextHotspots || [] });
        }
        newSet.slots.push({ angle: slotMeta.angle, images });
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

  // ---------- DOM refs ----------

  const stageEl = document.getElementById("stage");
  const stageImg = document.getElementById("stageImg");
  const hotspotLayer = document.getElementById("hotspotLayer");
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
    for (let i = 0; i < n; i++) slots.push({ angle: Math.round((i * 360) / n), images: [] });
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
        for (const img of slot.images) {
          if (!img) continue;
          img.nextHotspots = img.nextHotspots.filter(h => h.targetSetId !== set.id);
        }
      }
    }
    state.currentSetId = state.sets[0] ? state.sets[0].id : null;
    state.currentSlotIndex = 0;
    state.currentImageIndex = 0;
    setStatus(`Izbrisan "${set.name}".`);
    renderAll();
    if (folderMode && rootDirHandle) {
      try { await rootDirHandle.removeEntry(`set-${set.id}`, { recursive: true }); } catch (err) { /* ignore */ }
      scheduleFolderSave();
    }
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
    if (!slot) return null;
    return slot.images[state.currentImageIndex] || null;
  }

  function selectSet(id) {
    state.currentSetId = id;
    state.currentSlotIndex = 0;
    state.currentImageIndex = 0;
    renderAll();
  }

  function hasRealImage(slot) { return slot.images.some(Boolean); }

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
      if (best && bestDiff <= (360 / n) / 2) { slot.images = best.images; claimed.add(bestIdx); }
    }
    set.slotCount = n;
    set.slots = fresh;
    state.currentSlotIndex = 0;
    state.currentImageIndex = 0;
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
      fresh.push({ angle, images: stop.images });
      if (stop === currentStop) newCurrentIndex = i;
    });
    set.slotCount = k;
    set.slots = fresh;
    state.currentSlotIndex = newCurrentIndex;
    state.currentImageIndex = Math.min(state.currentImageIndex, Math.max(0, fresh[newCurrentIndex].images.length - 1));
    setStatus(`Trak strnjen na ${k} smeri (od prej ${oldCount}).`);
  }

  function nearestSlotIndexByAngle(set, angle) {
    const step = 360 / set.slotCount;
    let best = 0, bestDiff = Infinity;
    for (let i = 0; i < set.slotCount; i++) {
      let diff = Math.abs(i * step - angle);
      diff = Math.min(diff, 360 - diff);
      if (diff < bestDiff) { bestDiff = diff; best = i; }
    }
    return best;
  }

  // ---------- Stage geometry ----------
  // The displayed photo is letterboxed (object-fit: contain) inside #stage;
  // this maps between screen pixels and the photo's own 0..1 content rect,
  // which is what angle/distance math and stored hotspots must use.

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
  }

  // ---------- Persistence (localStorage autosave) ----------

  function serializeProject() {
    return {
      version: 2,
      sets: state.sets.map(s => ({
        id: s.id, name: s.name, slotCount: s.slotCount,
        slots: s.slots.map(slot => ({
          angle: slot.angle,
          images: slot.images.map(img => img ? {
            src: img.src,
            nextHotspots: img.nextHotspots.map(h => ({ x: h.x, y: h.y, targetSetId: h.targetSetId })),
          } : null),
        })),
      })),
    };
  }

  function loadProject(data) {
    state.sets = data.sets || [];
    let maxId = 0;
    for (const s of state.sets) maxId = Math.max(maxId, s.id);
    state.nextId = maxId + 1;
    state.currentSetId = state.sets[0] ? state.sets[0].id : null;
    state.currentSlotIndex = 0;
    state.currentImageIndex = 0;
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

      const firstImg = set.slots[0].images[0];
      if (firstImg && firstImg.src) {
        const img = document.createElement("img");
        img.src = firstImg.src;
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

    if (!set || !slot) {
      posReadout.textContent = "—";
    } else {
      const depthLabel = slot.images.length ? `${state.currentImageIndex + 1}/${slot.images.length}` : "0/0";
      posReadout.textContent = `Smer: ${slot.angle}\u00b0 \u00b7 Globina: ${depthLabel}`;
    }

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
      select.addEventListener("change", () => {
        h.targetSetId = select.value ? parseInt(select.value) : null;
        renderStage();
      });
      row.appendChild(select);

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

  function renderStage() {
    if (folderMode) scheduleFolderSave(); else saveToLocalStorage();
    const img = getCurrentImage();
    hotspotLayer.innerHTML = "";
    renderAngleFilm();

    if (!img || !img.src) {
      stageImg.classList.add("hidden");
      stageEl.classList.add("empty");
      return;
    }
    stageEl.classList.remove("empty");
    stageImg.classList.remove("hidden");
    stageImg.src = img.src;

    const draw = () => {
      const rect = getPhotoRect();
      for (const h of img.nextHotspots) {
        const dot = document.createElement("div");
        dot.className = "hotspotDot";
        dot.style.left = (rect.left - rect.containerLeft + h.x * rect.width) + "px";
        dot.style.top = (rect.top - rect.containerTop + h.y * rect.height) + "px";
        const targetSet = state.sets.find(s => s.id === h.targetSetId);
        dot.title = targetSet ? `Naprej \u2192 ${targetSet.name}` : "Naprej (ni izbran cilj)";
        if (!targetSet) dot.style.background = "#ff9d3b";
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

      const depthIdx = Math.min(state.currentImageIndex, Math.max(0, slot.images.length - 1));
      const repImg = slot.images[depthIdx];

      if (repImg && repImg.src) {
        const img = document.createElement("img");
        img.src = repImg.src;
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
        state.currentImageIndex = Math.min(state.currentImageIndex, Math.max(0, slot.images.length - 1));
        renderSidePanel();
        renderStage();
      });

      if (repImg) {
        item.draggable = true;
        item.addEventListener("dragstart", (e) => {
          dragSourceSlotIndex = idx;
          dragSourceDepthIndex = depthIdx;
          e.dataTransfer.effectAllowed = "move";
          try { e.dataTransfer.setData("text/plain", String(idx)); } catch (err) { /* ignore */ }
          item.classList.add("dragging");
        });
        item.addEventListener("dragend", () => {
          item.classList.remove("dragging");
          dragSourceSlotIndex = null;
          dragSourceDepthIndex = null;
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
        swapImageBetweenSlots(set, dragSourceSlotIndex, dragSourceDepthIndex, idx, depthIdx);
        state.currentSlotIndex = idx;
        state.currentImageIndex = depthIdx;
        dragSourceSlotIndex = null;
        dragSourceDepthIndex = null;
        setStatus(`Slika premaknjena na ${slot.angle}\u00b0.`);
        renderSetsBar();
        renderSidePanel();
        renderStage();
      });

      track.appendChild(item);
    });

    const active = track.querySelector(".filmItem.active");
    if (active) active.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  }

  // ---------- Navigation ----------

  function swapImageBetweenSlots(set, srcSlotIdx, srcDepth, dstSlotIdx, dstDepth) {
    const srcSlot = set.slots[srcSlotIdx];
    const dstSlot = set.slots[dstSlotIdx];
    while (srcSlot.images.length <= srcDepth) srcSlot.images.push(null);
    while (dstSlot.images.length <= dstDepth) dstSlot.images.push(null);
    const tmp = srcSlot.images[srcDepth];
    srcSlot.images[srcDepth] = dstSlot.images[dstDepth];
    dstSlot.images[dstDepth] = tmp;
  }

  function stepAngle(dir) {
    const set = getCurrentSet();
    if (!set) return;
    const newIdx = (state.currentSlotIndex + dir + set.slotCount) % set.slotCount;

    if (state.moveMode) {
      const img = getCurrentImage();
      if (!img) { setStatus("Ni slike na trenutni poziciji za premik."); return; }
      swapImageBetweenSlots(set, state.currentSlotIndex, state.currentImageIndex, newIdx, state.currentImageIndex);
      state.currentSlotIndex = newIdx;
      setStatus(`Slika premaknjena na ${set.slots[newIdx].angle}\u00b0.`);
      renderSetsBar();
      renderSidePanel();
      renderStage();
      return;
    }

    state.currentSlotIndex = newIdx;
    state.currentImageIndex = 0;
    renderSidePanel();
    renderStage();
  }

  function stepDepth(dir) {
    const slot = getCurrentSlot();
    if (!slot || !slot.images.length) return;
    state.currentImageIndex = Math.max(0, Math.min(slot.images.length - 1, state.currentImageIndex + dir));
    renderSidePanel();
    renderStage();
  }

  function navigateByClick(relX, relY) {
    const set = getCurrentSet();
    if (!set) return;

    const dx = relX - 0.5, dy = relY - 0.5;
    let angle = (Math.atan2(dx, -dy) * 180) / Math.PI;
    if (angle < 0) angle += 360;

    const dist = Math.hypot(dx, dy);
    const maxDist = 0.5; // normalized half-diagonal reach of the photo
    const fraction = Math.max(0, Math.min(1, dist / maxDist));

    const slotIndex = nearestSlotIndexByAngle(set, angle);
    const slot = set.slots[slotIndex];
    const depthIndex = slot.images.length ? Math.round(fraction * (slot.images.length - 1)) : 0;

    state.currentSlotIndex = slotIndex;
    state.currentImageIndex = depthIndex;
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
    while (slot.images.length <= state.currentImageIndex) slot.images.push(null);

    if (folderMode) {
      const ext = extFromMime(file.type);
      const fileName = `a${String(state.currentSlotIndex).padStart(3, "0")}_d${state.currentImageIndex}.${ext}`;
      try {
        const setDir = await getSetDirHandle(set, { create: true });
        await writeFile(setDir, fileName, file);
        slot.images[state.currentImageIndex] = { src: URL.createObjectURL(file), fileName, nextHotspots: [] };
      } catch (err) {
        setStatus("Napaka pri pisanju datoteke: " + err.message);
        return;
      }
    } else {
      const src = await readFileAsDataURL(file);
      slot.images[state.currentImageIndex] = { src, nextHotspots: [] };
    }

    setStatus(`Slika nalo\u017eena (${slot.angle}\u00b0, globina ${state.currentImageIndex + 1}).`);
    renderSetsBar();
    renderSidePanel();
    renderStage();
  }

  // ---------- Event wiring ----------

  document.getElementById("btnAddSet").addEventListener("click", () => addSet());
  document.getElementById("btnDeleteSet").addEventListener("click", deleteCurrentSet);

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

  document.getElementById("btnImportSetFolder").addEventListener("click", importSetFolder);
  document.getElementById("btnAngleLeft").addEventListener("click", () => stepAngle(-1));
  document.getElementById("btnAngleRight").addEventListener("click", () => stepAngle(1));
  document.getElementById("btnDepthLeft").addEventListener("click", () => stepDepth(-1));
  document.getElementById("btnDepthRight").addEventListener("click", () => stepDepth(1));

  document.getElementById("btnAppendDepth").addEventListener("click", () => {
    const slot = getCurrentSlot();
    if (!slot) return;
    slot.images.push(null);
    state.currentImageIndex = slot.images.length - 1;
    renderSidePanel();
    renderStage();
    imageUploadInput.click();
  });

  document.getElementById("btnDeleteImage").addEventListener("click", async () => {
    const set = getCurrentSet();
    const slot = getCurrentSlot();
    if (!slot || !slot.images.length) return;
    const removed = slot.images[state.currentImageIndex];
    slot.images.splice(state.currentImageIndex, 1);
    state.currentImageIndex = Math.max(0, Math.min(slot.images.length - 1, state.currentImageIndex));
    if (folderMode && removed && removed.fileName && set) {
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
      img.nextHotspots.push({ x: relX, y: relY, targetSetId: null });
      renderSidePanel();
      renderStage();
      setStatus("Dodan \"Naprej\" marker \u2014 izberi cilj v stranski plo\u0161\u010di.");
    } else {
      navigateByClick(relX, relY);
    }
  });

  window.addEventListener("resize", renderStage);

  // ---------- Export / Import ----------

  document.getElementById("btnExport").addEventListener("click", () => {
    const payload = serializeProject();
    const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "pano-project.json";
    a.click();
    URL.revokeObjectURL(url);
    setStatus(`Export: ${state.sets.length} setov.`);
  });

  document.getElementById("importInput").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        loadProject(data);
        renderAll();
        setStatus(`Import: ${state.sets.length} setov.`);
      } catch (err) {
        setStatus("Napaka pri uvozu: " + err.message);
      }
    };
    reader.readAsText(file);
    e.target.value = "";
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
