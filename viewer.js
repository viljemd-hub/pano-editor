(() => {
  "use strict";

  let project = null; // { markers: [...] }
  let currentMarkerId = null;
  let currentSlotIndex = 0;

  const galleryView = document.getElementById("gallery");
  const viewerView = document.getElementById("viewer");
  const galleryGrid = document.getElementById("galleryGrid");
  const galleryEmpty = document.getElementById("galleryEmpty");
  const stageImg = document.getElementById("stageImg");
  const caption = document.getElementById("caption");
  const btnForward = document.getElementById("btnForward");

  document.getElementById("importInput").addEventListener("change", onImport);
  document.getElementById("btnClose").addEventListener("click", showGallery);
  document.getElementById("btnPrev").addEventListener("click", () => rotate(-1));
  document.getElementById("btnNext").addEventListener("click", () => rotate(1));
  btnForward.addEventListener("click", goForward);

  function onImport(e) {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      project = JSON.parse(reader.result);
      renderGallery();
    };
    reader.readAsText(file);
    e.target.value = "";
  }

  function frontSlotIndex(marker) {
    if (marker.slots[0] && marker.slots[0].image) return 0;
    const i = marker.slots.findIndex(s => s.image);
    return i >= 0 ? i : 0;
  }

  function renderGallery() {
    galleryGrid.innerHTML = "";
    galleryEmpty.classList.toggle("hidden", project.markers.length > 0);

    for (const m of project.markers) {
      const idx = frontSlotIndex(m);
      const slot = m.slots[idx];

      const item = document.createElement("div");
      item.className = "galleryItem";

      const img = document.createElement("img");
      img.loading = "lazy";
      img.src = slot.image || "";
      item.appendChild(img);

      const label = document.createElement("div");
      label.className = "label";
      label.textContent = m.name;
      item.appendChild(label);

      item.addEventListener("click", () => openViewer(m.id, idx));
      galleryGrid.appendChild(item);
    }
  }

  function getMarker(id) {
    return project.markers.find(m => m.id === id);
  }

  function nearestSlotIndex(marker, angle) {
    const step = 360 / marker.slotCount;
    let best = 0, bestDiff = Infinity;
    for (let i = 0; i < marker.slotCount; i++) {
      let diff = Math.abs(i * step - angle);
      diff = Math.min(diff, 360 - diff);
      if (diff < bestDiff) { bestDiff = diff; best = i; }
    }
    return best;
  }

  function openViewer(markerId, slotIndex) {
    currentMarkerId = markerId;
    currentSlotIndex = slotIndex;
    galleryView.classList.remove("active");
    viewerView.classList.add("active");
    renderStage();
  }

  function showGallery() {
    viewerView.classList.remove("active");
    galleryView.classList.add("active");
  }

  function renderStage() {
    const marker = getMarker(currentMarkerId);
    const slot = marker.slots[currentSlotIndex];

    stageImg.src = slot.image || "";
    caption.textContent = `${marker.name} \u2014 ${slot.angle}\u00b0`;
    btnForward.classList.toggle("hidden", !slot.linkedMarkerId);

    preloadAdjacent(marker, currentSlotIndex);
  }

  function rotate(dir) {
    const marker = getMarker(currentMarkerId);
    currentSlotIndex = (currentSlotIndex + dir + marker.slotCount) % marker.slotCount;
    renderStage();
  }

  function goForward() {
    const marker = getMarker(currentMarkerId);
    const slot = marker.slots[currentSlotIndex];
    if (!slot.linkedMarkerId) return;

    const target = getMarker(slot.linkedMarkerId);
    // keep facing the same world-frame angle, so moving forward does not spin the view around
    const continuationSlot = nearestSlotIndex(target, slot.angle);

    currentMarkerId = target.id;
    currentSlotIndex = continuationSlot;
    renderStage();
  }

  function preloadAdjacent(marker, idx) {
    const offsets = [-2, -1, 1, 2];
    for (const off of offsets) {
      const i = (idx + off + marker.slotCount) % marker.slotCount;
      const img = marker.slots[i].image;
      if (img) new Image().src = img;
    }
    const slot = marker.slots[idx];
    if (slot.linkedMarkerId) {
      const target = getMarker(slot.linkedMarkerId);
      const ci = nearestSlotIndex(target, slot.angle);
      const img = target.slots[ci].image;
      if (img) new Image().src = img;
    }
  }
})();
