// Clean up: photos that exist more than once. Decides which copy stays, moves the others to the trash.
import { $, api, esc, fmtBytes, fmtDate, icon, load, plural, store, thumbURL } from "./core.js";
import { dialog, openPhoto, toast } from "./ui.js";
import { openCompare } from "./compare.js";
import { hasSmallCopy, isDeletable, keeperOf, kindOf, toggle, trashOf as trashOfGroup } from "./keepers.js";

const PAGE = 60;
const OTHER_MOMENT = 60; // seconds between "copies" from which they may not be copies at all

// groups: [{files, furthestDistance}]
export const duplicates = { groups: null, busy: false, error: "" };
const DEF = {
  strategy: null,
  sort: "savings",
  threshold: 0.04,
  neverKeep: "thumbnails",
  thumbOnly: false,
  sameName: false,
  sameTime: false,
};
const options = Object.fromEntries(Object.entries(DEF).map(([k, d]) => [k, load(`:${k}`, d)]));
options.threshold = Number(options.threshold) || DEF.threshold;
const setOpt = (k, v) => {
  options[k] = v;
  store(`:${k}`, v);
};
let tab = ["close", "similar", "related"].includes(load(":tab", "close")) ? load(":tab", "close") : "close";
let page = 0,
  active = false;
// Clicks survive a page reload: fileID → true (to the trash) / false (keep).
const overrides = new Map(Object.entries(load(":overrides", {})).map(([k, v]) => [Number(k), v]));
const saveOverrides = () => store(":overrides", Object.fromEntries(overrides));
// Only true copies are marked by themselves. In the other tabs the photos differ, so the user has to ask for it.
const auto = { close: true, similar: false, related: false };

// ---------- Which photos stay (keepers.js) ----------
const rules = (strategy = options.strategy) => ({
  strategy,
  neverKeep: options.neverKeep,
  thumbOnly: options.thumbOnly,
  auto,
});
const trashOf = (g, strategy) => trashOfGroup(g, rules(strategy), overrides);
const sum = (files) => files.reduce((s, f) => s + (f.size || 0), 0);
const timeDiff = (g) => {
  const t = g.files.map((f) => f.creationTime).filter((x) => x > 0);
  return t.length > 1 ? (Math.max(...t) - Math.min(...t)) / 1e6 : 0;
};
const baseName = (f) =>
  (f.title || "")
    .replace(/\.[^.]+$/, "")
    .trim()
    .toLowerCase(); // IMG_1.HEIC = img_1.jpg
const passes = (g) =>
  (!options.thumbOnly || hasSmallCopy(g, rules())) &&
  (!options.sameName || g.files.every((f) => baseName(f) === baseName(g.files[0]))) &&
  (!options.sameTime || (g.files.every((f) => f.creationTime > 0) && timeDiff(g) <= 1));
const inTab = (t) => (duplicates.groups || []).filter((g) => kindOf(g) === t && passes(g));
export function markedIn(t, strategy = options.strategy) {
  const groups = inTab(t),
    files = groups.flatMap((g) => trashOf(g, strategy));
  return { groups, files, bytes: sum(files) };
}

const latest = (g) => Math.max(...g.files.map((f) => f.creationTime));
const SORTS = {
  savings: (a, b) =>
    sum(b.files) - Math.max(...b.files.map((f) => f.size)) - (sum(a.files) - Math.max(...a.files.map((f) => f.size))),
  date: (a, b) => latest(b) - latest(a),
  count: (a, b) => b.files.length - a.files.length,
  worst: (a, b) => b.furthestDistance - a.furthestDistance,
  timeDiff: (a, b) => timeDiff(b) - timeDiff(a),
};
if (!SORTS[options.sort]) options.sort = DEF.sort;

// ---------- Rendering ----------
$("similar").innerHTML = `<div class="wrap">
  <header class="page-head"><h1>Clean up</h1>
    <div class="seg" id="sTabs" role="group" aria-label="How alike"></div><span class="grow"></span>
    <div class="menu-wrap"><button class="quiet" data-pop="sOptions" aria-expanded="false">${icon("options")} Options</button>
      <div class="pop hidden" id="sOptions">
        <label>Which copy to keep<select id="sStrategy"><option value="largest">Best quality</option><option value="smallest">Smallest file</option><option value="oldestUpload">Added first</option><option value="newestUpload">Added last</option></select></label>
        <label>Order<select id="sSort"><option value="savings">Most space first</option><option value="date">Newest first</option><option value="count">Most copies first</option><option value="worst">Least alike first</option><option value="timeDiff">Furthest apart in time</option></select></label>
        <label>How alike photos must be<input id="sThreshold" type="range" min="0.002" max="0.1" step="0.002"><small><span>only copies</span><span>loosely alike</span></small></label>
        <hr>
        <label class="check"><input type="checkbox" id="sName"> Only with the same file name</label>
        <label class="check"><input type="checkbox" id="sTime"> Only taken in the same second</label>
        <label>Never keep the copy in album<input id="sNever" type="text" placeholder="e.g. thumbnails"></label>
        <label class="check"><input type="checkbox" id="sThumb"> Only delete from that album</label>
      </div></div></header>
  <div id="sBody"></div></div>
  <div class="bar hidden" id="sBar"></div>`;

const LABEL = { close: "Copies", similar: "Very alike", related: "A bit alike" };
const INTRO = {
  close: `The faded copies go to the trash. Click a photo to change that.`,
  similar: `Often several shots of one moment. Nothing is marked; click the ones you don't need.`,
  related: `These only resemble each other. Click the ones you don't need.`,
};
function photoHTML(f, g, trash) {
  const del = trash.includes(f),
    stays = !del && trash.length > 0;
  const mark = del ? `${icon("trash")} Trash` : stays ? `${icon("check")} Keep` : "";
  return `<div class="shot ${del ? "del" : stays ? "keep" : ""}">
    <button class="shot-img" data-file="${f.id}" aria-pressed="${del}" aria-label="${esc(f.title)}, ${del ? "goes to the trash" : "stays"}" ${isDeletable(f, rules()) ? "" : "disabled"}><img loading="lazy" src="${thumbURL(f.id)}" alt="">
      <span class="mark">${mark}</span></button>
    <button class="round-btn" data-zoom="${f.id}" aria-label="See full size" title="See full size">${icon("expand")}</button>
    <p><b>${f.size ? fmtBytes(f.size) : "Size unknown"}</b>${f.favorite ? " · Favourite" : ""}<br><span title="${esc(f.title)}">${f.width ? `${f.width} × ${f.height}` : esc(f.title)}</span><br><span title="${esc(f.albums.join(", "))}">${esc(f.albums.join(", "))}</span></p></div>`;
}
const MINUTE = 60,
  HOUR = 60 * MINUTE,
  DAY = 24 * HOUR;
function duration(seconds) {
  if (seconds < 2 * HOUR) return `${Math.round(seconds / MINUTE)} min`;
  return seconds < 2 * DAY ? `${Math.round(seconds / HOUR)} hours` : `${Math.round(seconds / DAY)} days`;
}
function groupHTML(g) {
  const trash = trashOf(g),
    gap = timeDiff(g),
    i = duplicates.groups.indexOf(g);
  const files = [...g.files].sort((a, b) => (b.size || 0) - (a.size || 0));
  return `<article class="group n${Math.min(files.length, 4)}" data-g="${i}">
    <header><b>${esc(fmtDate(files[0].creationTime) || files[0].title)}</b>
      ${gap > OTHER_MOMENT ? `<span class="warn" title="Real copies usually share the time they were taken">Taken ${duration(gap)} apart, look closely</span>` : ""}
      <span class="grow"></span><button class="link" data-compare>Compare</button></header>
    <div class="shots">${files.map((f) => photoHTML(f, g, trash)).join("")}</div></article>`;
}
function choiceHTML() {
  const groups = inTab("close").length ? inTab("close") : duplicates.groups;
  const size = (s) => fmtBytes(markedIn("close", s).bytes);
  const ex = [...groups].sort(SORTS.savings)[0],
    big = keeperOf(ex.files, rules("largest")),
    small = keeperOf(ex.files, rules("smallest"));
  const opt = (s, f, title, text) =>
    `<button class="choice" data-strategy="${s}"><img src="${thumbURL(f.id)}" alt=""><span><b>${title}</b><span>${text}</span><strong>Frees ${size(s)}</strong></span></button>`;
  return `<div class="choose"><h2>Which copy would you like to keep?</h2><p class="muted">${plural(inTab("close").length, "photo exists", "photos exist")} more than once, for example as an original and a compressed copy. Nothing is deleted yet, and you can change this any time.</p>
    <div class="choices">${opt("largest", big, "The best quality", `Keeps the original, like this one with ${fmtBytes(big.size)}.`)}
    ${opt("smallest", small, "The smallest file", `Keeps the compressed copy, here ${fmtBytes(small.size)}. The originals go to the trash.`)}</div></div>`;
}
let shown = [];
function render() {
  document.dispatchEvent(new CustomEvent("easy-ente:similar"));
  if (!active) return;
  const body = $("sBody"),
    ready = !!duplicates.groups && !duplicates.busy && !duplicates.error;
  const choosing = ready && duplicates.groups.length > 0 && !options.strategy;
  $("sTabs").classList.toggle("hidden", !ready || choosing);
  $("sBar").classList.add("hidden");
  if (duplicates.error) {
    body.innerHTML = `<div class="empty"><h1>That didn't work</h1><p>${esc(duplicates.error)}</p><button class="primary" data-retry>Try again</button></div>`;
    return;
  }
  if (!ready) {
    body.innerHTML = `<div class="empty"><h1>Looking for duplicates …</h1><p>All photos are being compared. This can take a moment for a large library.</p></div>`;
    return;
  }
  if (choosing) {
    body.innerHTML = choiceHTML();
    return;
  }
  $("sTabs").innerHTML = Object.entries(LABEL)
    .map(
      ([k, l]) => `<button data-tab="${k}" aria-pressed="${k === tab}">${l} <small>${inTab(k).length}</small></button>`,
    )
    .join("");
  shown = inTab(tab).sort(SORTS[options.sort]);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE));
  page = Math.min(page, pages - 1);
  body.innerHTML = shown.length ? listHTML(pages) : emptyHTML();
  renderBar();
}
function listHTML(pages) {
  const mark =
    tab === "close" ? "" : `<button data-auto>${auto[tab] ? "Unmark all" : "Keep only one of each"}</button>`;
  const reset = tabHasClicks() ? `<button class="link" data-reset>Undo my clicks</button>` : "";
  return `<div class="intro"><p>${INTRO[tab]}</p>${mark}${reset}</div>
    <div class="groups">${shown
      .slice(page * PAGE, page * PAGE + PAGE)
      .map(groupHTML)
      .join("")}</div>${pagerHTML(pages)}`;
}
function pagerHTML(pages) {
  if (pages < 2) return "";
  const button = (to, label, name) =>
    `<button data-page="${to}" ${to >= 0 && to < pages ? "" : "disabled"} aria-label="${label}">${icon(name)}</button>`;
  return `<p class="center pager">${button(page - 1, "Previous page", "back")} ${page + 1} of ${pages} ${button(page + 1, "Next page", "next")}</p>`;
}
function emptyHTML() {
  const alike = tab === "close" ? inTab("similar").length : 0;
  const filtered = options.sameName || options.sameTime || options.thumbOnly;
  let text = "No photos here.";
  if (filtered) text = "Some groups may be hidden by your options.";
  else if (alike) text = `${plural(alike, "group", "groups")} of photos look very alike, though.`;
  else if (tab === "close") text = "Every photo exists only once.";
  return `<div class="empty"><h1>${tab === "close" ? "No copies left" : "Nothing here"}</h1><p>${text}</p>
    ${alike ? `<button class="primary" data-tab="similar">Look through them</button>` : ""}</div>`;
}
const tabHasClicks = () => shown.some((g) => g.files.some((f) => overrides.has(f.id)));
function renderBar() {
  const { files, bytes } = markedIn(tab),
    bar = $("sBar");
  bar.classList.toggle("hidden", !shown.length);
  bar.innerHTML = `<p>${files.length ? `<b>${fmtBytes(bytes)}</b> to free up in ${plural(files.length, "photo", "photos")}` : "No photos marked"}</p><button class="danger" id="sTrash" ${files.length ? "" : "disabled"}>${icon("trash")} Move to trash</button>`;
}

// ---------- Actions ----------
let searches = 0;
export async function compute() {
  const search = ++searches; // a newer search, e.g. after changing the option, replaces this one
  duplicates.busy = true;
  duplicates.error = "";
  render();
  let groups = null,
    error = "";
  try {
    groups = (await api("/api/similar", { threshold: options.threshold })).groups || [];
  } catch (err) {
    error = err.message;
  }
  if (search !== searches) return;
  if (groups) {
    duplicates.groups = groups;
    page = 0;
  }
  duplicates.error = error;
  duplicates.busy = false;
  render();
}
export const resetGroups = () => {
  duplicates.groups = null;
  duplicates.error = "";
};

$("sBody").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset,
    el = b.closest("[data-g]"),
    g = el && duplicates.groups[Number(el.dataset.g)];
  if (d.file) {
    const swapped = toggle(
      g,
      g.files.find((f) => f.id === Number(d.file)),
      rules(),
      overrides,
    );
    if (swapped && g.files.length > 2) toast("One photo of each group always stays.");
    saveOverrides();
    el.outerHTML = groupHTML(g);
    renderBar();
    $("sBody").querySelector(`[data-file="${d.file}"]`)?.focus({ preventScroll: true });
  } else if (d.zoom) {
    const f = g.files.find((x) => x.id === Number(d.zoom));
    openPhoto(f.id, `${f.title} · ${fmtBytes(f.size)}`);
  } else if ("compare" in d)
    openCompare(g.files, trashOf(g), (id) => {
      for (const f of g.files) overrides.set(f.id, f.id !== id);
      saveOverrides();
      render();
    });
  else if (d.tab) setTab(d.tab);
  else if (d.strategy) {
    setOpt("strategy", d.strategy);
    sync();
    render();
    scrollTo(0, 0);
  } else if ("auto" in d) {
    auto[tab] = !auto[tab];
    forgetClicks();
    render();
  } else if ("reset" in d) {
    forgetClicks();
    render();
  } else if (d.page) {
    page = Number(d.page);
    render();
    scrollTo(0, 0);
  } else if ("retry" in d) compute();
});
function forgetClicks() {
  for (const g of shown) for (const f of g.files) overrides.delete(f.id);
  saveOverrides();
}
$("sTabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-tab]");
  if (b) setTab(b.dataset.tab);
});
function setTab(next) {
  tab = next;
  store(":tab", tab);
  page = 0;
  render();
}
$("sBar").addEventListener("click", (e) => {
  if (e.target.closest("#sTrash")) confirmTrash();
});

function confirmTrash() {
  const { groups, files, bytes } = markedIn(tab),
    n = plural(files.length, "photo", "photos");
  // Say so when a better copy is about to go than the one that stays.
  const losesBest = (g) => {
    const trash = trashOf(g),
      stay = g.files.filter((f) => !trash.includes(f));
    return trash.some((f) => stay.every((kept) => (kept.size || 0) < (f.size || 0)));
  };
  const originals = groups.some(losesBest);
  dialog({
    title: `Move ${n} to the trash?`,
    okText: `Move ${n}`,
    danger: true,
    body: `<p>This frees up <b>${fmtBytes(bytes)}</b>. ${originals ? "Some of them are originals in full quality; of those, a smaller copy stays." : "One copy of each photo stays."}</p><p class="muted">You can restore them from the trash in the Ente app for 30 days.</p>`,
    onOk: async () => {
      const res = await api("/api/trash", { fileIDs: files.map((f) => f.id) });
      const gone = new Set(res.trashed);
      for (const g of duplicates.groups) g.files = g.files.filter((f) => !gone.has(f.id));
      duplicates.groups = duplicates.groups.filter((g) => g.files.length > 1);
      for (const id of gone) overrides.delete(id);
      saveOverrides();
      render();
      if (res.error) throw new Error(`${gone.size} moved, then something went wrong: ${res.error}`);
      toast(`${n} moved to the trash, ${fmtBytes(bytes)} freed`, { ms: 8000 });
    },
  });
}

// ---------- Options ----------
function sync() {
  $("sStrategy").value = options.strategy || "largest";
  $("sSort").value = options.sort;
  $("sThreshold").value = options.threshold;
  $("sNever").value = options.neverKeep;
  $("sThumb").checked = options.thumbOnly;
  $("sName").checked = options.sameName;
  $("sTime").checked = options.sameTime;
}
sync();
for (const [id, key, prop = "value"] of [
  ["sStrategy", "strategy"],
  ["sSort", "sort"],
  ["sNever", "neverKeep"],
  ["sThumb", "thumbOnly", "checked"],
  ["sName", "sameName", "checked"],
  ["sTime", "sameTime", "checked"],
]) {
  $(id).addEventListener("change", () => {
    setOpt(key, $(id)[prop]);
    page = 0;
    if (duplicates.groups) render();
  });
}
$("sThreshold").addEventListener("change", () => {
  setOpt("threshold", Number($("sThreshold").value));
  compute();
});

document.addEventListener("easy-ente:view", (e) => {
  active = e.detail.view === "similar";
  if (!active) return;
  render();
  if (!duplicates.groups && !duplicates.busy) compute();
});
