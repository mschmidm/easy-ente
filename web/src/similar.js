// Similar images: groups of similar photos, keep/delete selection, trash.
import { TOKEN, $, api, fmtBytes, fmtDate, esc, load, store } from "./core.js";
import { show } from "./nav.js";
import { openCompare } from "./compare.js";

const CLOSE = 0.001, SIMILAR = 0.02; // same tab thresholds as Android
const PAGE = 60;

export let groups = null;       // [{files, furthestDistance}]
let tab;
let page = 0;
const selected = new Set(); // file IDs marked for deletion
// Manual clicks survive a page reload: fileID -> true (delete) / false (keep).
const overrides = new Map(Object.entries(load(":overrides", {})).map(([k, v]) => [Number(k), v]));
const saveOverrides = () => store(":overrides", Object.fromEntries(overrides));
for (const [id, key] of [["strategy", ":strategy"], ["sort", ":sort"], ["threshold", ":threshold"], ["neverKeep", ":neverKeep"]]) {
  const v = load(key, null); if (v !== null) $(id).value = v;
  $(id).addEventListener("change", () => store(key, $(id).value));
}
$("thresholdVal").textContent = parseFloat($("threshold").value).toFixed(3);
tab = load(":tab", "close");
$("thumbOnly").checked = load(":thumbOnly", false);
$("thumbOnly").addEventListener("change", () => { store(":thumbOnly", $("thumbOnly").checked); page = 0; applyStrategy(); });
for (const id of ["sameName", "sameTime"]) {
  $(id).checked = load(":" + id, false);
  $(id).addEventListener("change", () => { store(":" + id, $(id).checked); page = 0; render(); });
}

// Files in these albums are never kept (e.g. an album of downscaled copies),
// unless every file of the group is in one of them.
const neverKeepAlbums = () => $("neverKeep").value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const inNeverKeep = (f, names) => f.albums.some((a) => names.includes(a.trim().toLowerCase()));
// Thumbnail mode: only groups with a thumbnail and a non-thumbnail copy, and only thumbnails get deleted.
const thumbOnly = () => $("thumbOnly").checked;
const isThumbPair = (g, names = neverKeepAlbums()) => {
  const n = g.files.filter((f) => inNeverKeep(f, names)).length;
  return n > 0 && n < g.files.length;
};
const deletable = (f, names = neverKeepAlbums()) => !thumbOnly() || inNeverKeep(f, names);

function keeperOf(g, strategy) {
  const names = neverKeepAlbums();
  const allowed = g.files.filter((f) => !inNeverKeep(f, names));
  const fs = allowed.length ? allowed : g.files;
  const bySize = (dir) => {
    const known = fs.filter((f) => f.size > 0);
    const pool = known.length ? known : fs;
    return pool.reduce((a, b) => (dir * (b.size - a.size) > 0 ? b : a));
  };
  switch (strategy) {
    case "largest": return bySize(1);
    case "oldestUpload": return fs.reduce((a, b) => (b.id < a.id ? b : a));
    case "newestUpload": return fs.reduce((a, b) => (b.id > a.id ? b : a));
    default: return bySize(-1);
  }
}

function applyStrategy() {
  const strategy = $("strategy").value;
  const names = neverKeepAlbums();
  selected.clear();
  for (const g of groups) {
    if (thumbOnly()) {
      if (isThumbPair(g, names)) for (const f of g.files) if (inNeverKeep(f, names) && !f.favorite) selected.add(f.id);
      continue;
    }
    const keep = keeperOf(g, strategy);
    for (const f of g.files) if (f !== keep && !f.favorite) selected.add(f.id);
  }
  for (const [id, del] of overrides) { if (del) selected.add(id); else selected.delete(id); }
  render();
}

const inDistanceTab = (g, t) =>
  t === "close" ? g.furthestDistance <= CLOSE :
  t === "similar" ? g.furthestDistance > CLOSE && g.furthestDistance <= SIMILAR :
  t === "related" ? g.furthestDistance > SIMILAR : true;
// "IMG_1234.HEIC" and "img_1234.jpg" count as the same name.
const baseName = (f) => (f.title || "").replace(/\.[^.]+$/, "").trim().toLowerCase();
const sameName = (g) => g.files.every((f) => baseName(f) === baseName(g.files[0]));
const SAME_TIME_SECONDS = 1;
const passesFilters = (g) =>
  (!thumbOnly() || isThumbPair(g)) &&
  (!$("sameName").checked || sameName(g)) &&
  (!$("sameTime").checked || (g.files.every((f) => f.creationTime > 0) && timeDiff(g) <= SAME_TIME_SECONDS));
const inTab = (g, t) => inDistanceTab(g, t) && passesFilters(g);
// A file counts as marked only if it may be deleted in the current mode.
export const isMarked = (f) => selected.has(f.id) && deletable(f);

function savings(g) {
  return g.files.reduce((s, f) => s + (isMarked(f) ? f.size : 0), 0);
}

// Copies of the same photo share a capture time; a gap hints at a false match.
const timeDiff = (g) => {
  const ts = g.files.map((f) => f.creationTime).filter((t) => t > 0);
  return ts.length > 1 ? (Math.max(...ts) - Math.min(...ts)) / 1e6 : 0; // seconds
};
const fmtDiff = (s) => s < 1 ? "same capture time" : s < 120 ? `Δ ${Math.round(s)} s` :
  s < 7200 ? `Δ ${Math.round(s / 60)} min` : s < 172800 ? `Δ ${Math.round(s / 3600)} h` : `Δ ${Math.round(s / 86400)} days`;
const SUSPICIOUS_SECONDS = 60;

function visibleGroups() {
  const list = groups.filter((g) => inTab(g, tab));
  const sort = $("sort").value;
  if (sort === "savings") list.sort((a, b) => savings(b) - savings(a));
  else if (sort === "count") list.sort((a, b) => b.files.length - a.files.length);
  else if (sort === "worst") list.sort((a, b) => b.furthestDistance - a.furthestDistance);
  else if (sort === "best") list.sort((a, b) => a.furthestDistance - b.furthestDistance);
  else if (sort === "timeDiff") list.sort((a, b) => timeDiff(b) - timeDiff(a));
  else list.sort((a, b) => Math.max(...b.files.map((f) => f.creationTime)) - Math.max(...a.files.map((f) => f.creationTime)));
  return list;
}

// Only files from the current tab are trashed, like on Android.
function selectionInTab() {
  const ids = [], blocked = [];
  let bytes = 0;
  for (const g of groups) {
    if (!inTab(g, tab)) continue;
    const sel = g.files.filter(isMarked);
    if (sel.length === 0) continue;
    if (sel.length === g.files.length) { blocked.push(g); continue; } // never delete a whole group
    for (const f of sel) { ids.push(f.id); bytes += f.size; }
  }
  return { ids, bytes, blocked };
}

function renderTabs() {
  const tabs = [["close", "Nearly identical ≤0.001"], ["similar", "Similar ≤0.02"], ["related", "Related"], ["all", "All"]];
  $("tabs").innerHTML = tabs.map(([k, label]) =>
    `<button data-tab="${k}" class="${k === tab ? "on" : ""}">${label} (${groups.filter((g) => inTab(g, k)).length})</button>`).join("");
}

function tileHTML(f, g) {
  const del = isMarked(f);
  const dims = f.width && f.height ? `${f.width}×${f.height}` : "";
  return `<div class="tile ${del ? "del" : "keep"}" data-id="${f.id}">
    <div class="img"><img loading="lazy" src="/api/thumb/${f.id}?t=${TOKEN}" alt=""></div>
    <div class="meta">
      <div class="meta-top">
        <span class="size">${f.size ? fmtBytes(f.size) : "size ?"} ${f.favorite ? "★" : ""}</span>
        <span class="badge">${del ? "DELETE" : "KEEP"}</span>
        <button class="zoom" data-zoom="${f.id}" title="View original">⤢</button>
      </div>
      <div class="muted">${esc(dims)} ${dims ? "·" : ""} ${fmtDate(f.creationTime)}</div>
      <div class="name" title="${esc(f.title)}">${esc(f.title)}</div>
      <div class="albums" title="${esc(f.albums.join(", "))}">${esc(f.albums.join(", "))}</div>
    </div>
  </div>`;
}

function render() {
  renderTabs();
  const list = visibleGroups();
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  page = Math.min(page, pages - 1);
  const slice = list.slice(page * PAGE, page * PAGE + PAGE);
  $("groups").innerHTML = slice.map((g) => {
    const all = g.files.every(isMarked);
    const files = [...g.files].sort((a, b) => (b.size || 0) - (a.size || 0));
    return `<div class="group">
      <div class="group-head"><b>${g.files.length} images</b>
        <span>distance ${g.furthestDistance.toFixed(4)}</span>
        <span>saves ${fmtBytes(savings(g))}</span>
        <button class="cmpBtn" data-cmp="${g.files.map((f) => f.id).join(",")}" style="padding:2px 10px;font-size:12px">Compare</button>
        <span class="${timeDiff(g) > SUSPICIOUS_SECONDS ? "warn" : ""}">${fmtDiff(timeDiff(g))}</span>
        ${all ? `<span class="warn allwarn">All marked – this group will be skipped</span>` : ""}
      </div>
      <div class="tiles">${files.map((f) => tileHTML(f, g)).join("")}</div>
    </div>`;
  }).join("") || `<div class="card muted">No groups in this tab.</div>`;
  $("pager").innerHTML = pages > 1
    ? `<button data-page="${page - 1}" ${page === 0 ? "disabled" : ""}>←</button>
       <span class="muted">Page ${page + 1} / ${pages}</span>
       <button data-page="${page + 1}" ${page >= pages - 1 ? "disabled" : ""}>→</button>` : "";
  const totalFiles = list.reduce((s, g) => s + g.files.length, 0);
  const suspicious = list.filter((g) => timeDiff(g) > SUSPICIOUS_SECONDS).length;
  const worst = list.reduce((m, g) => Math.max(m, g.furthestDistance), 0);
  $("summary").textContent = `${list.length} groups · ${totalFiles} images in this tab · max. distance ${worst.toFixed(4)} · ` +
    `${suspicious} groups with a differing capture time (> ${SUSPICIOUS_SECONDS} s)`;
  updateBar();
}

function updateBar() {
  const { ids, bytes, blocked } = selectionInTab();
  $("selInfo").textContent = `${ids.length} files marked · ${fmtBytes(bytes)} freed` +
    (blocked.length ? ` · ${blocked.length} groups fully marked (will be skipped)` : "");
  $("trashBtn").disabled = ids.length === 0;
}

export async function compute() {
  $("recompute").disabled = true;
  try {
    const res = await api("/api/similar", { threshold: parseFloat($("threshold").value) });
    groups = res.groups;
    page = 0;
    show("main");
    applyStrategy();
  } catch (err) {
    show("syncing"); $("syncErr").textContent = err.message;
  }
  $("recompute").disabled = false;
}

$("groups").addEventListener("click", (e) => {
  const cmpBtn = e.target.closest("[data-cmp]");
  if (cmpBtn) { openCompare(cmpBtn.dataset.cmp.split(",").map(Number)); return; }
  const zoom = e.target.closest("[data-zoom]");
  if (zoom) {
    e.stopPropagation();
    openLightbox(Number(zoom.dataset.zoom));
    return;
  }
  const tile = e.target.closest(".tile");
  if (!tile) return;
  const id = Number(tile.dataset.id);
  const g = groups.find((g) => g.files.some((f) => f.id === id));
  const file = g.files.find((f) => f.id === id);
  if (!deletable(file)) return; // thumbnail mode: originals can't be marked
  if (selected.has(id)) selected.delete(id); else selected.add(id);
  const del = selected.has(id);
  overrides.set(id, del); saveOverrides();
  tile.classList.toggle("del", del); tile.classList.toggle("keep", !del);
  tile.querySelector(".badge").textContent = del ? "DELETE" : "KEEP";
  // Refresh the group header (savings / warning) without re-rendering everything.
  const head = tile.closest(".group").querySelector(".group-head");
  const all = g.files.every(isMarked);
  head.children[2].textContent = `saves ${fmtBytes(savings(g))}`;
  head.querySelector(".allwarn")?.remove();
  if (all) head.insertAdjacentHTML("beforeend", `<span class="warn allwarn">All marked – this group will be skipped</span>`);
  updateBar();
});
// Grid uses Ente's small thumbnails; the original is only downloaded here.
function openLightbox(id) {
  const f = groups.flatMap((g) => g.files).find((f) => f.id === id);
  const img = $("lightboxImg");
  $("lightboxInfo").textContent = `Loading original … (${f?.size ? fmtBytes(f.size) : "unknown size"})`;
  img.onerror = null;
  img.src = `/api/thumb/${id}?t=${TOKEN}`;
  $("lightbox").classList.remove("hidden");
  const full = new Image();
  full.onload = () => { if (!$("lightbox").classList.contains("hidden")) { img.src = full.src; $("lightboxInfo").textContent = `Original · ${f?.title ?? ""}`; } };
  full.onerror = () => { $("lightboxInfo").textContent = "Original can't be shown here (e.g. HEIC/Live Photo in Chrome, or a download error) – showing the thumbnail."; };
  full.src = `/api/original/${id}?t=${TOKEN}`;
}
$("lightbox").addEventListener("click", () => { $("lightbox").classList.add("hidden"); $("lightboxImg").src = ""; });
$("tabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-tab]"); if (!b) return;
  tab = b.dataset.tab; store(":tab", tab); page = 0; render(); window.scrollTo(0, 0);
});
$("pager").addEventListener("click", (e) => {
  const b = e.target.closest("[data-page]"); if (!b) return;
  page = Number(b.dataset.page); render(); window.scrollTo(0, 0);
});
$("strategy").addEventListener("change", applyStrategy);
$("neverKeep").addEventListener("change", applyStrategy);
$("sort").addEventListener("change", () => { page = 0; render(); });
$("threshold").addEventListener("input", () => { $("thresholdVal").textContent = parseFloat($("threshold").value).toFixed(3) + " – \"Recompute\""; });
$("recompute").addEventListener("click", compute);
$("resetSel").addEventListener("click", () => { overrides.clear(); saveOverrides(); applyStrategy(); });
$("clearSel").addEventListener("click", () => {
  for (const g of groups) if (inTab(g, tab)) for (const f of g.files) { selected.delete(f.id); overrides.set(f.id, false); }
  saveOverrides();
  render();
});

// ---------- Trash ----------
$("trashBtn").addEventListener("click", () => {
  const { ids, bytes, blocked } = selectionInTab();
  $("confirmText").textContent = `${ids.length} files (${fmtBytes(bytes)}) from this tab will be moved to the trash.` +
    (blocked.length ? ` ${blocked.length} groups where everything is marked will be skipped.` : "");
  $("confirmErr").textContent = "";
  $("confirm").classList.remove("hidden");
});
$("confirmNo").addEventListener("click", () => $("confirm").classList.add("hidden"));
$("confirmYes").addEventListener("click", async () => {
  const { ids } = selectionInTab();
  $("confirmYes").disabled = true; $("confirmYes").textContent = "Moving …";
  try {
    const res = await api("/api/trash", { fileIDs: ids });
    const done = new Set(res.trashed);
    for (const g of groups) g.files = g.files.filter((f) => !done.has(f.id));
    groups = groups.filter((g) => g.files.length > 1);
    for (const id of done) { selected.delete(id); overrides.delete(id); }
    saveOverrides();
    if (res.error) { $("confirmErr").textContent = `${done.size} moved, then an error: ${res.error}`; }
    else $("confirm").classList.add("hidden");
    render();
  } catch (err) { $("confirmErr").textContent = err.message; }
  $("confirmYes").disabled = false; $("confirmYes").textContent = "Move";
});

export const resetGroups = () => { groups = null; };
