// easy-ente · Gesichter & Personen.
import { TOKEN, $, api, esc, fmtDate, load, store } from "./core.js";

// ---------- Helpers ----------
const nf = (n) => Number(n || 0).toLocaleString("en-US");
const pct = (p) => `${Math.round((p || 0) * 100)} %`;
const enc = encodeURIComponent;
const faceURL = (id) => `/api/face/${enc(id)}?t=${TOKEN}`;
const thumbURL = (fileID) => `/api/thumb/${enc(fileID)}?t=${TOKEN}`;
const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
const plural = (n, one, many) => `${nf(n)} ${n === 1 ? one : many}`;
const personName = (p) => (p && p.name && p.name.trim()) || (p && p.hidden ? "Ignored (unnamed)" : "Unnamed");
const reducedMotion = () => { try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const initials = (name) => (String(name || "?").trim().split(/\s+/).slice(0, 2).map((w) => w[0] || "").join("") || "?").toUpperCase();
const faceImg = (id, cls = "", lazy = true) =>
  id ? `<img class="${cls}" ${lazy ? 'loading="lazy"' : ""} src="${esc(faceURL(id))}" data-face="${esc(id)}" alt="" draggable="false">`
     : `<div class="${cls} f-noface">?</div>`;
const isTextInput = (el) => !!el && (el.isContentEditable || el.tagName === "TEXTAREA" ||
  (el.tagName === "INPUT" && !["checkbox", "radio", "range", "button", "submit"].includes(el.type)));
const h = (html) => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild; };

// ---------- Global state ----------
const F = {
  view: null,          // "faces" | "people" | null
  state: null,         // /api/faces/state
  stateErr: "",
  pollT: null,
  modal: null,         // open modal controller
  inflight: 0,         // running action requests (undo waits for them)
  undoBusy: false,
};

// Filters (persisted).
const DEF = { source: "open", sort: "size", minFaces: 2, minBlur: 10, minScore: 0.8 };
const opts = Object.assign({}, DEF, load(":faces:opts", {}));
if (!["open", "ignored"].includes(opts.source)) opts.source = DEF.source;
if (!["size", "confidence"].includes(opts.sort)) opts.sort = DEF.sort;
const reviewIgnored = () => opts.source === "ignored";
opts.minFaces = [1, 2, 3, 5, 10].includes(Number(opts.minFaces)) ? Number(opts.minFaces) : DEF.minFaces;
opts.minBlur = Math.min(1000, Math.max(10, Number(opts.minBlur) || DEF.minBlur));
opts.minScore = Math.min(1, Math.max(0.8, Number(opts.minScore) || DEF.minScore));
const saveOpts = () => store(":faces:opts", opts);
// Sharpness slider: 0…1000 maps logarithmically onto 10…1000.
const blurFromSlider = (v) => 10 * Math.pow(100, Number(v) / 1000);
const sliderFromBlur = (b) => Math.round((1000 * Math.log(b / 10)) / Math.log(100));

// People lookups (cached per state object).
let peopleCache = { st: null, visible: [], byId: new Map() };
function people() {
  const st = F.state;
  if (peopleCache.st !== st) {
    const all = (st && st.people) || [];
    peopleCache = {
      st,
      visible: all.filter((p) => !p.hidden).sort((a, b) => (b.faceCount || 0) - (a.faceCount || 0)),
      byId: new Map(all.map((p) => [p.id, p])),
    };
  }
  return peopleCache;
}
function searchPeople(q, { exclude = null, limit = 8 } = {}) {
  const list = people().visible.filter((p) => p.id !== exclude);
  const n = norm(q);
  if (!n) return list.slice(0, limit);
  const pre = [], word = [], sub = [];
  for (const p of list) {
    const nm = norm(p.name);
    if (!nm) continue;
    if (nm.startsWith(n)) pre.push(p);
    else if (nm.split(/[\s\-]+/).some((w) => w.startsWith(n))) word.push(p);
    else if (nm.includes(n)) sub.push(p);
  }
  return [...pre, ...word, ...sub].slice(0, limit);
}
function addLocalPerson(p) {
  if (!F.state) return;
  F.state = { ...F.state, people: [...(F.state.people || []).filter((x) => x.id !== p.id), p] };
}
// Remember a fresh undo entry locally so Z works before the next state poll.
function noteUndo(res) {
  if (!F.state || !res) return;
  F.state = { ...F.state, undo: [{ id: res.undoID, message: res.message || "" }, ...(F.state.undo || [])].slice(0, 20) };
}
function patchLocalPerson(id, patch) {
  if (!F.state) return;
  F.state = { ...F.state, people: (F.state.people || []).map((p) => (p.id === id ? { ...p, ...patch } : p)) };
}

// ---------- Toast ----------
const toastEl = h(`<div class="f-toast hidden" role="status" aria-live="polite"><span class="f-toast-msg"></span><button class="f-toast-undo">Undo <kbd>Z</kbd></button><button class="f-toast-x" title="Close">✕</button></div>`);
document.body.appendChild(toastEl);
let toastT = null;
function toast(msg, { undo = false, error = false, ms, res = null } = {}) {
  if (res) noteUndo(res);
  toastEl.querySelector(".f-toast-msg").textContent = msg;
  toastEl.querySelector(".f-toast-undo").classList.toggle("hidden", !undo);
  toastEl.classList.toggle("error", error);
  toastEl.classList.remove("hidden");
  clearTimeout(toastT);
  toastT = setTimeout(hideToast, ms ?? (undo ? 12000 : error ? 9000 : 5000));
}
function hideToast() { toastEl.classList.add("hidden"); }
toastEl.querySelector(".f-toast-undo").addEventListener("click", () => undo());
toastEl.querySelector(".f-toast-x").addEventListener("click", hideToast);
toastEl.addEventListener("mouseenter", () => clearTimeout(toastT));
toastEl.addEventListener("mouseleave", () => { toastT = setTimeout(hideToast, 4000); });

// ---------- Modal ----------
// Custom modal (never alert/confirm). Returns a controller.
function modal({ title, body = "", okText = "OK", cancelText = "Cancel", danger = false, okDisabled = false, onOk = null, wide = false }) {
  if (F.modal) F.modal.close();
  const el = h(`<div class="modal f-modal">
    <div class="card ${wide ? "wide" : ""}" role="dialog" aria-modal="true">
      <h2 style="margin-top:0">${esc(title)}</h2>
      <div class="f-modal-body"></div>
      <div class="err f-modal-err"></div>
      <div class="actions">
        <button class="f-modal-no">${esc(cancelText)}</button>
        <button class="${danger ? "danger" : "primary"} f-modal-ok">${esc(okText)}</button>
      </div>
    </div></div>`);
  document.body.appendChild(el);
  const okBtn = el.querySelector(".f-modal-ok"), errEl = el.querySelector(".f-modal-err");
  const ctl = {
    el, closed: false, onOk,
    body: el.querySelector(".f-modal-body"),
    setBody(html) { ctl.body.innerHTML = html; },
    setError(msg) { errEl.textContent = msg || ""; },
    setOk(enabled, fn) { okBtn.disabled = !enabled; if (fn !== undefined) ctl.onOk = fn; },
    setOkText(t) { okBtn.textContent = t; },
    hideOk() { okBtn.classList.add("hidden"); el.querySelector(".f-modal-no").textContent = "Close"; },
    close() { if (ctl.closed) return; ctl.closed = true; el.remove(); if (F.modal === ctl) F.modal = null; },
    async ok() {
      if (okBtn.disabled || okBtn.classList.contains("hidden") || !ctl.onOk) return;
      okBtn.disabled = true; ctl.setError("");
      const label = okBtn.textContent; okBtn.textContent = "Please wait …";
      try { const keep = await ctl.onOk(ctl); if (keep !== true) ctl.close(); }
      catch (err) { ctl.setError(err.message); }
      okBtn.disabled = false; okBtn.textContent = label;
    },
  };
  if (typeof body === "string") ctl.setBody(body); else if (body) ctl.body.appendChild(body);
  okBtn.disabled = okDisabled;
  okBtn.addEventListener("click", () => ctl.ok());
  el.querySelector(".f-modal-no").addEventListener("click", () => ctl.close());
  el.addEventListener("mousedown", (e) => { if (e.target === el) ctl.close(); });
  F.modal = ctl;
  setTimeout(() => { if (!ctl.closed && !el.contains(document.activeElement)) okBtn.focus(); }, 0);
  return ctl;
}

// ---------- Person picker (type-ahead dropdown attached to an input) ----------
// source(q) → items; onPick(item, event); defaultIdx(items, q) → highlighted index (-1 = none).
function attachPicker(input, dd, { source, render, onPick, defaultIdx = () => 0, onEnterNone = null, onEsc = null, onChange = null }) {
  const st = { items: [], idx: 0, open: false };
  const draw = () => {
    if (!st.open || !st.items.length) { dd.classList.add("hidden"); dd.innerHTML = ""; return; }
    dd.innerHTML = st.items.map((it, i) => `<div class="f-dd-item ${i === st.idx ? "on" : ""}" data-i="${i}">${render(it)}</div>`).join("");
    dd.classList.remove("hidden");
  };
  const update = () => {
    st.items = source(input.value);
    st.idx = Math.min(defaultIdx(st.items, input.value), st.items.length - 1);
    st.open = true; draw();
    if (onChange) onChange(st);
  };
  input.addEventListener("input", update);
  input.addEventListener("focus", update);
  input.addEventListener("blur", () => setTimeout(() => { st.open = false; draw(); }, 120));
  input.addEventListener("keydown", (e) => {
    e.stopPropagation(); // global shortcuts never fire while typing
    if (e.key === "ArrowDown") { e.preventDefault(); if (!st.open) update(); st.idx = Math.min(st.items.length - 1, st.idx + 1); draw(); onChange && onChange(st); }
    else if (e.key === "ArrowUp") { e.preventDefault(); st.idx = Math.max(onEnterNone ? -1 : 0, st.idx - 1); draw(); onChange && onChange(st); }
    else if (e.key === "Enter") {
      e.preventDefault();
      const it = st.idx >= 0 ? st.items[st.idx] : null;
      if (it && !(e.shiftKey && onEnterNone)) onPick(it, e);
      else if (onEnterNone) onEnterNone(e);
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (onEsc) onEsc(e); else { if (input.value) { input.value = ""; update(); } else input.blur(); }
    }
  });
  dd.addEventListener("mousedown", (e) => {
    const item = e.target.closest(".f-dd-item"); if (!item) return;
    e.preventDefault();
    onPick(st.items[Number(item.dataset.i)], e);
  });
  return { update, st, close() { st.open = false; draw(); } };
}
const personItem = (p, prefix = "") =>
  `${faceImg(p.avatarFaceID, "f-dd-face")}<span class="f-dd-name">${prefix}${esc(personName(p))}</span><span class="f-dd-count">${nf(p.faceCount)}</span>`;

// ---------- Context popover (hover a face) ----------
const popEl = h(`<div class="f-pop hidden"></div>`);
document.body.appendChild(popEl);
const ctxCache = new Map(); // faceID → Promise<context>
let hoverEl = null, hoverT = null;
function faceContext(id) {
  if (!ctxCache.has(id)) {
    const p = api(`/api/face-context/${enc(id)}`);
    p.catch(() => ctxCache.delete(id));
    ctxCache.set(id, p);
  }
  return ctxCache.get(id);
}
function hidePop() { clearTimeout(hoverT); hoverEl = null; popEl.classList.add("hidden"); }
function placePop(anchor) {
  const r = anchor.getBoundingClientRect(), pw = popEl.offsetWidth || 340, ph = popEl.offsetHeight || 300;
  let left = r.right + 12;
  if (left + pw > window.innerWidth - 8) left = Math.max(8, r.left - pw - 12);
  const top = Math.min(Math.max(8, r.top + r.height / 2 - ph / 2), Math.max(8, window.innerHeight - ph - 8));
  popEl.style.left = `${left}px`; popEl.style.top = `${top}px`;
}
async function showPop(img) {
  const id = img.dataset.face;
  popEl.innerHTML = `<div class="f-pop-load muted">Loading photo …</div>`;
  popEl.classList.remove("hidden"); placePop(img);
  let c;
  try { c = await faceContext(id); } catch (err) { if (hoverEl === img) popEl.innerHTML = `<div class="err">${esc(err.message)}</div>`; return; }
  if (hoverEl !== img) return;
  const b = c.box || {};
  const box = b.w ? `<div class="f-pop-box" style="left:${b.x * 100}%;top:${b.y * 100}%;width:${b.w * 100}%;height:${b.h * 100}%"></div>` : "";
  const albums = (c.albums || []).join(", ");
  popEl.innerHTML = `<div class="f-pop-img"><img src="${esc(thumbURL(c.fileID))}" alt="">${box}</div>
    <div class="f-pop-meta"><div class="f-pop-title">${esc(c.title || "")}</div>
      <div class="muted">${esc(fmtDate(c.creationTime))}</div>
      ${albums ? `<div class="muted f-pop-albums">${esc(albums)}</div>` : ""}</div>`;
  const im = popEl.querySelector("img");
  im.addEventListener("load", () => { if (hoverEl === img) placePop(img); });
  placePop(img);
}
document.addEventListener("mouseover", (e) => {
  if (!F.view) return;
  const img = e.target.closest ? e.target.closest("img[data-face]") : null;
  if (img === hoverEl) return;
  hidePop();
  if (!img || img.closest(".f-pop, .f-dd")) return;
  hoverEl = img;
  hoverT = setTimeout(() => { if (hoverEl === img) showPop(img); }, 300);
});
window.addEventListener("scroll", hidePop, { passive: true });

// ---------- DOM skeletons ----------
$("faces").innerHTML = `<div class="wrap fv">
  <div class="f-head">
    <div class="f-stats"></div>
    <div class="f-progress" title="Share of assigned + ignored faces"><div></div></div>
    <div class="f-msg muted"></div>
  </div>
  <div class="toolbar f-toolbar">
    <label title="&quot;Ignored groups&quot; shows previously ignored faces with suggestions from your people – so you can find people you've since created.">Show
      <select id="fSource">
        <option value="open">Open groups</option>
        <option value="ignored">Ignored groups</option>
      </select>
    </label>
    <label>Sort by
      <select id="fSort">
        <option value="size">Largest groups first</option>
        <option value="confidence">Most confident suggestions first</option>
      </select>
    </label>
    <label title="Hide groups with fewer faces">Min. faces
      <select id="fMinFaces">${[1, 2, 3, 5, 10].map((n) => `<option value="${n}">${n}</option>`).join("")}</select>
    </label>
    <label title="Sharpness = variance of the Laplace filter over the face crop. Higher = sharper. Faces below this value are hidden (logarithmic scale 10–1000).">Sharpness ≥
      <input id="fBlur" type="range" min="0" max="1000" step="1"><span class="f-val" id="fBlurVal"></span>
    </label>
    <label title="Detection confidence of the face detector (0.80–1.00). Higher = more confident it's a real face. Faces below this are hidden.">Detection ≥
      <input id="fScore" type="range" min="0.8" max="1" step="0.01"><span class="f-val" id="fScoreVal"></span>
    </label>
    <span class="grow"></span>
    <button id="fBulk" title="Ignore all groups with only one face that meet the sharpness and detection filters, all at once">Ignore visible single faces…</button>
    <button id="fRecluster" title="Reload people from the server and regroup the open faces">Regroup</button>
  </div>
  <div class="f-summary muted" id="fSummary"></div>
  <div class="f-notready card hidden" id="fNotReady"><div class="f-spinner"></div><div><b>Preparing faces …</b><div class="muted f-notready-msg"></div></div></div>
  <div class="f-rows" id="fRows"></div>
  <div class="f-more" id="fMore"></div>
</div>`;

$("people").innerHTML = `<div class="wrap pv">
  <div class="f-notready card hidden" id="pNotReady"><div class="f-spinner"></div><div><b>Preparing faces …</b><div class="muted f-notready-msg"></div></div></div>
  <div id="pList">
    <div class="toolbar">
      <input id="pSearch" type="search" placeholder="Search person… (/)" autocomplete="off" spellcheck="false" style="width:260px">
      <label title="Also show ignored people (strangers)"><input type="checkbox" id="pShowHidden"> Show ignored</label>
      <span class="grow"></span>
      <span class="muted" id="pCount"></span>
    </div>
    <div class="p-grid" id="pGrid"></div>
    <div id="pGridMore"></div>
    <div id="pHiddenSec"></div>
  </div>
  <div id="pDetail" class="hidden"></div>
</div>`;

// ---------- State polling ----------
function setState(st) {
  const wasReady = F.state ? F.state.ready : null;
  F.state = st; F.stateErr = "";
  if (!st.ready) R.needLoad = true;
  renderStateUI();
  if (st.ready && F.view === "faces" && R.needLoad) loadRows(true);
  if (st.ready && wasReady === false && F.view === "people") renderPeople(true);
}
async function refreshState() {
  try { setState(await api("/api/faces/state")); }
  catch (err) { F.stateErr = err.message; renderStateUI(); }
}
let stateSoonT = null;
function refreshStateSoon() { clearTimeout(stateSoonT); stateSoonT = setTimeout(refreshState, 400); }
function schedulePoll() {
  clearTimeout(F.pollT);
  if (!F.view) return;
  const fast = !F.state || !F.state.ready;
  F.pollT = setTimeout(async () => { if (F.view && !document.hidden) await refreshState(); schedulePoll(); }, fast ? 1000 : 5000);
}

function renderStateUI() {
  const st = F.state;
  const fv = $("faces");
  if (st && st.stats) {
    const s = st.stats;
    fv.querySelector(".f-stats").innerHTML =
      `<b>${nf(s.unassigned)}</b> open · <b>${nf(s.rows)}</b> groups · ${nf(s.assigned)} assigned · ${nf(s.ignored)} ignored · ${nf(s.faces)} faces total`;
    const done = s.faces ? ((s.assigned + s.ignored) / s.faces) * 100 : 0;
    fv.querySelector(".f-progress > div").style.width = `${Math.min(100, done).toFixed(1)}%`;
  }
  fv.querySelector(".f-msg").textContent = F.stateErr ? `Error: ${F.stateErr}` : (st && st.message) || "";
  const notReady = !!st && !st.ready;
  for (const id of ["fNotReady", "pNotReady"]) {
    $(id).classList.toggle("hidden", !notReady);
    $(id).querySelector(".f-notready-msg").textContent = (st && st.message) || "";
  }
  if (!st) { $("fNotReady").classList.remove("hidden"); $("fNotReady").querySelector(".f-notready-msg").textContent = F.stateErr || "Loading status …"; }
  $("fRows").classList.toggle("hidden", !st || notReady);
  $("fMore").classList.toggle("hidden", !st || notReady);
  $("fRecluster").disabled = notReady;
  $("fBulk").disabled = notReady || reviewIgnored();
  if (F.view === "people" && !P.detail) renderPeople(false);
}

// ---------- View switching ----------
function enterView(v) {
  const nv = v === "faces" || v === "people" ? v : null;
  if (nv === F.view) return;
  F.view = nv;
  hidePop();
  if (!nv) { clearTimeout(F.pollT); hideToast(); if (F.modal) F.modal.close(); return; }
  if (nv === "faces" && F.rowsDirty) { R.needLoad = true; F.rowsDirty = false; }
  if (nv === "people") renderPeople(true);
  renderStateUI();
  refreshState().then(schedulePoll);
}
document.addEventListener("easy-ente:view", (e) => enterView(e.detail));

// =====================================================================
// Faces view
// =====================================================================
const PAGE_ROWS = 30, GRID_PAGE = 240;
const R = {
  rows: [],            // loaded row objects in display order
  byKey: new Map(),
  total: 0,
  loading: false,
  done: false,
  err: "",
  gen: 0,              // bumps on reset, discards stale responses
  skew: 0,             // duplicates seen while paging (server order shifted)
  active: null,
  needLoad: true,
};
const rowsEl = $("fRows"), moreEl = $("fMore");

function rowParams(offset, limit, o = opts) {
  const q = { offset, limit, source: o.source, sort: o.sort, minFaces: o.minFaces, minBlur: Math.round(o.minBlur), minScore: o.minScore.toFixed(2) };
  if (o.maxFaces) q.maxFaces = o.maxFaces;
  return new URLSearchParams(q).toString();
}

async function loadRows(reset = false, { keepActive = null } = {}) {
  if (reset) {
    R.gen++; R.rows = []; R.byKey.clear(); R.done = false; R.skew = 0; R.active = null; R.err = "";
    R.needLoad = false; rowsEl.innerHTML = "";
  } else if (R.loading || R.done) return;
  const gen = R.gen;
  R.loading = true; renderMore();
  try {
    const res = await api(`/api/faces/rows?${rowParams(R.rows.length + R.skew, PAGE_ROWS)}`);
    if (gen !== R.gen) return;
    R.total = res.total || 0; R.err = "";
    const got = res.rows || [];
    appendRows(got);
    if (!got.length || R.rows.length + R.skew >= R.total) R.done = true;
    if (!R.active && R.rows.length) setActive(keepActive && R.byKey.get(keepActive) || R.rows[0], false);
  } catch (err) {
    if (gen === R.gen) R.err = err.message;
  } finally {
    if (gen === R.gen) { R.loading = false; renderMore(); renderSummary(); maybeLoadMore(); }
  }
}
function appendRows(list) {
  const frag = document.createDocumentFragment();
  for (const d of list) {
    if (R.byKey.has(d.key)) { R.skew++; continue; }
    const r = makeRow(d);
    R.rows.push(r); R.byKey.set(r.key, r); frag.appendChild(r.el);
  }
  rowsEl.appendChild(frag);
}
function maybeLoadMore() {
  if (R.loading || R.done || R.err || F.view !== "faces") return;
  const i = R.active ? R.rows.indexOf(R.active) : 0;
  if (R.rows.length - i <= 8) loadRows();
}
function renderMore() {
  if (R.loading) moreEl.innerHTML = `<div class="muted">Loading groups …</div>`;
  else if (R.err) moreEl.innerHTML = `<div class="err">Error while loading: ${esc(R.err)}</div><button data-more="retry">Try again</button>`;
  else if (!R.rows.length && R.done && reviewIgnored()) moreEl.innerHTML = `<div class="card f-empty"><b>No ignored groups</b><div class="muted">There are no ignored faces with the current filters. Loosen sharpness, detection, or "Min. faces".</div></div>`;
  else if (!R.rows.length && R.done) moreEl.innerHTML = `<div class="card f-empty"><b>No open groups</b><div class="muted">There's nothing left to assign with the current filters. Loosen the filters (e.g. "Min. faces" = 1) to see more.</div></div>`;
  else if (R.done) moreEl.innerHTML = `<div class="muted">End of list · ${plural(R.rows.length, "group", "groups")}</div>`;
  else moreEl.innerHTML = `<button data-more="load">Load more groups</button>`;
}
moreEl.addEventListener("click", (e) => {
  const b = e.target.closest("[data-more]"); if (!b) return;
  R.err = ""; loadRows();
});
if ("IntersectionObserver" in window) {
  new IntersectionObserver((ents) => { if (ents.some((x) => x.isIntersecting)) { if (!R.err) loadRows(); } }, { rootMargin: "900px" }).observe(moreEl);
}
function renderSummary() {
  const i = R.active ? R.rows.indexOf(R.active) + 1 : 0;
  $("fSummary").textContent = F.state && !F.state.ready ? "" :
    `${plural(R.total, "group", "groups")} with these filters` + (i ? ` · active: #${nf(i)}` : "") + ` · ${nf(R.rows.length)} loaded`;
}

// ----- Row rendering -----
function makeRow(d) {
  const r = { key: d.key, data: d, el: document.createElement("div"), busy: false, gone: false,
    expanded: false, unchecked: new Set(), shown: GRID_PAGE, lastIdx: null, mode: null };
  r.el.className = "fr";
  r.el._row = r;
  renderRow(r);
  return r;
}
const ALT = /Mac/.test(navigator.platform) ? "⌥" : "Alt+";
const LEGEND = () => `<kbd>1</kbd>–<kbd>5</kbd> assign · <kbd>⇧</kbd><kbd>1</kbd>–<kbd>5</kbd> not this person · <kbd>${ALT}</kbd><kbd>1</kbd>–<kbd>5</kbd> exclude face from matching · <kbd>N</kbd> new · <kbd>I</kbd> ${reviewIgnored() ? "leave ignored" : "ignore"} · <kbd>Space</kbd> skip · <kbd>E</kbd> expand · <kbd>/</kbd> search · <kbd>Z</kbd> undo · <kbd>↑</kbd>/<kbd>↓</kbd> switch`;

function sugHTML(s, i) {
  const p = s.probability || 0;
  const cls = p >= 0.85 ? "hi" : p >= 0.6 ? "mid" : "lo";
  const nm = esc(s.name || "Unnamed");
  return `<div class="sug ${cls}" data-i="${i}" title="Assign to ${nm} (${i + 1})">
    <span class="sug-key">${i + 1}</span>
    <button class="sug-x" data-act="reject" data-i="${i}" title="Not this person: ${nm} won't be suggested again for this group (⇧${i + 1})">✕</button>
    ${s.bestFaceID ? `<button class="sug-ex" data-act="exclude" data-i="${i}" title="Exclude this face of ${nm} from matching – photo stays assigned (${ALT}${i + 1})">⊘</button>` : ""}
    ${s.bestFaceID ? faceImg(s.bestFaceID, "sug-face", false) : `<div class="sug-face f-noface">${esc(initials(s.name))}</div>`}
    <div class="sug-name">${nm}</div>
    <div class="sug-prob"><span>${pct(p)}</span><i style="width:${Math.round(p * 100)}%"></i></div>
    <div class="sug-count">${plural(s.faceCount || 0, "face", "faces")}</div>
  </div>`;
}

function renderRow(r) {
  const d = r.data;
  const ids = d.faceIDs || [];
  const mini = ids.filter((id) => id !== d.coverFaceID).slice(0, 8);
  const rest = (d.faceCount || ids.length) - 1 - mini.length;
  const sugs = (d.suggestions || []).slice(0, 5);
  r.el.dataset.key = r.key;
  r.el.innerHTML = `
    <div class="fr-side">
      <div class="fr-cover">${faceImg(d.coverFaceID || ids[0], "", false)}</div>
      <div class="fr-count"><b>${nf(d.faceCount)}</b> ${d.faceCount === 1 ? "face" : "faces"}</div>
      <div class="fr-mini">${mini.map((id) => faceImg(id)).join("")}${rest > 0 ? `<span class="fr-mini-more">+${nf(rest)}</span>` : ""}</div>
    </div>
    <div class="fr-body">
      <div class="fr-top"><span class="fr-tag">ACTIVE</span>${r.key.startsWith("h:") ? `<span class="fr-tag fr-tag-ign" title="These faces are ignored. Assigning takes them out of the ignored person.">IGNORED</span>` : ""}<span class="fr-legend">${LEGEND()}</span><span class="fr-scope"></span><span class="fr-busy">Saving …</span><span class="fr-skipped">skipped</span></div>
      <div class="fr-sugs">${sugs.length ? sugs.map(sugHTML).join("") : `<div class="fr-nosug muted">No suggestions – search for a person or create a new one.</div>`}</div>
      <div class="fr-actions">
        <div class="f-search"><input class="fr-q" type="text" placeholder="Search person…  /" autocomplete="off" spellcheck="false"><div class="f-dd hidden"></div></div>
        <button data-act="new">New person <kbd>N</kbd></button>
        ${r.key.startsWith("h:")
          ? `<button data-act="ignore" title="Stays ignored – move on to the next group">Leave ignored <kbd>I</kbd></button>`
          : `<button data-act="ignore" title="Ignore as a stranger – these faces will never be suggested again">Ignore <kbd>I</kbd></button>`}
        <button data-act="skip">Skip <kbd>Space</kbd></button>
        <button data-act="expand" class="fr-expand-btn">${r.expanded ? "Collapse" : "All faces"} <kbd>E</kbd></button>
      </div>
      <div class="fr-new hidden">
        <div class="f-search"><input class="fr-name" type="text" placeholder="New person's name" autocomplete="off" spellcheck="false"><div class="f-dd hidden"></div></div>
        <button data-act="new-ok" class="primary">Create</button>
        <button data-act="new-cancel">Cancel <kbd>Esc</kbd></button>
        <span class="fr-new-hint muted"></span>
      </div>
      <div class="fr-err err"></div>
    </div>
    <div class="fr-grid-wrap ${r.expanded ? "" : "hidden"}"></div>`;
  r.el.classList.toggle("active", R.active === r);
  r.el.classList.toggle("expanded", r.expanded);
  if (r.expanded) renderGrid(r);
  wireRowInputs(r);
  updateScope(r);
}

function renderGrid(r) {
  const ids = r.data.faceIDs || [];
  const wrap = r.el.querySelector(".fr-grid-wrap");
  const shown = ids.slice(0, r.shown);
  wrap.innerHTML = `<div class="fr-grid-head">
      <span class="fr-sel-info"></span>
      <button data-act="check-all">All</button><button data-act="check-none">None</button><button data-act="check-invert">Invert</button>
      <span class="muted">Click = on/off · ⇧-click = range · actions only apply to checked faces</span>
    </div>
    <div class="fr-grid">${shown.map((id, i) => `<div class="gf ${r.unchecked.has(id) ? "off" : ""}" data-idx="${i}">
      ${faceImg(id)}<input type="checkbox" tabindex="-1" ${r.unchecked.has(id) ? "" : "checked"}></div>`).join("")}</div>
    ${ids.length > r.shown ? `<button data-act="more-faces" class="fr-more-faces">Show ${nf(ids.length - r.shown)} more faces</button>` : ""}`;
}

function actionFaces(r) {
  const ids = r.data.faceIDs || [];
  return r.expanded ? ids.filter((id) => !r.unchecked.has(id)) : ids.slice();
}
function updateScope(r) {
  const total = (r.data.faceIDs || []).length;
  const n = actionFaces(r).length;
  const scope = r.el.querySelector(".fr-scope");
  scope.textContent = r.expanded ? `Actions apply to ${nf(n)} of ${nf(total)} faces` : "";
  scope.classList.toggle("partial", r.expanded && n < total);
  const info = r.el.querySelector(".fr-sel-info");
  if (info) info.textContent = `${nf(n)} of ${nf(total)} checked`;
}
function rowErr(r, msg) { const e = r.el.querySelector(".fr-err"); if (e) e.textContent = msg || ""; }
function setBusy(r, on) { r.busy = on; r.el.classList.toggle("busy", on); }

function wireRowInputs(r) {
  // Search type-ahead: Enter assigns the highlighted person.
  const q = r.el.querySelector(".fr-q");
  attachPicker(q, q.nextElementSibling, {
    source: (v) => (v.trim() ? searchPeople(v) : []),
    render: (p) => personItem(p),
    onPick: (p) => { q.blur(); act(r, "assign", { personID: p.id, name: p.name }); },
    onEsc: () => { if (q.value) { q.value = ""; q.dispatchEvent(new Event("input")); } else q.blur(); },
  });
  q.addEventListener("focus", () => setActive(r, false));
  // New person: suggest existing names to avoid duplicates.
  const nameIn = r.el.querySelector(".fr-name");
  const hint = r.el.querySelector(".fr-new-hint");
  const exact = (items, v) => items.findIndex((p) => norm(p.name) === norm(v) && norm(v));
  const picker = attachPicker(nameIn, nameIn.nextElementSibling, {
    source: (v) => (v.trim() ? searchPeople(v, { limit: 5 }) : []),
    render: (p) => personItem(p, "→ assign to: "),
    defaultIdx: (items, v) => exact(items, v),
    onPick: (p) => { closeNew(r); act(r, "assign", { personID: p.id, name: p.name }); },
    onEnterNone: () => submitNew(r),
    onEsc: () => closeNew(r),
    onChange: (st) => {
      const sel = st.idx >= 0 ? st.items[st.idx] : null;
      hint.innerHTML = sel
        ? `<kbd>Enter</kbd> assigns to the existing person "${esc(personName(sel))}" · <kbd>⇧</kbd><kbd>Enter</kbd> creates a new one anyway`
        : nameIn.value.trim() ? `<kbd>Enter</kbd> creates "${esc(nameIn.value.trim())}"` : "";
    },
  });
  r.newPicker = picker;
}

function openNew(r) {
  if (r.busy) return;
  r.mode = "new";
  const box = r.el.querySelector(".fr-new");
  box.classList.remove("hidden");
  r.el.querySelector(".fr-actions").classList.add("hidden");
  const inp = box.querySelector(".fr-name");
  inp.value = ""; inp.focus();
}
function closeNew(r) {
  r.mode = null;
  r.el.querySelector(".fr-new").classList.add("hidden");
  r.el.querySelector(".fr-actions").classList.remove("hidden");
  r.el.querySelector(".fr-new-hint").textContent = "";
  const inp = r.el.querySelector(".fr-name");
  inp.value = "";
  if (document.activeElement === inp) inp.blur();
}
function submitNew(r) {
  const name = r.el.querySelector(".fr-name").value.trim();
  if (!name) { rowErr(r, "Please enter a name."); return; }
  closeNew(r);
  act(r, "new", { name });
}

function setActive(r, scroll = true) {
  if (!r || r.gone) return;
  if (R.active && R.active !== r) R.active.el.classList.remove("active");
  R.active = r;
  r.el.classList.add("active");
  if (scroll) ensureVisible(r);
  renderSummary();
  maybeLoadMore();
}
function ensureVisible(r) {
  const header = document.querySelector("header");
  const hh = header ? header.offsetHeight : 0;
  const rect = r.el.getBoundingClientRect();
  const target = window.scrollY + rect.top - hh - Math.max(16, (window.innerHeight - hh) * 0.2);
  try { window.scrollTo({ top: Math.max(0, target), behavior: reducedMotion() ? "auto" : "smooth" }); } catch { /* jsdom */ }
}
function move(delta) {
  if (!R.rows.length) return;
  const i = R.active ? R.rows.indexOf(R.active) : -1;
  const next = R.rows[Math.max(0, Math.min(R.rows.length - 1, i + delta))];
  if (next && next !== R.active) setActive(next, true);
  else if (delta > 0 && !R.done) loadRows();
}

function removeRow(r) {
  if (r.gone) return;
  r.gone = true;
  const i = R.rows.indexOf(r);
  if (i >= 0) R.rows.splice(i, 1);
  R.byKey.delete(r.key);
  R.total = Math.max(0, R.total - 1);
  const wasActive = R.active === r;
  if (wasActive) { R.active = null; const next = R.rows[i] || R.rows[i - 1]; if (next) setActive(next, false); }
  const el = r.el;
  el.classList.remove("active");
  const finish = () => {
    el.remove();
    if (wasActive && R.active) ensureVisible(R.active);
  };
  if (reducedMotion()) finish();
  else {
    el.style.height = `${el.offsetHeight}px`;
    el.classList.add("leaving");
    requestAnimationFrame(() => { el.style.height = "0px"; });
    setTimeout(finish, 200);
  }
  renderSummary(); renderMore(); maybeLoadMore();
}
function replaceRow(r, d) {
  if (d.key !== r.key) { R.byKey.delete(r.key); r.key = d.key; R.byKey.set(r.key, r); }
  r.data = d; r.unchecked.clear(); r.mode = null; r.lastIdx = null;
  const hadFocus = r.el.contains(document.activeElement);
  renderRow(r);
  r.el.classList.remove("flash"); void r.el.offsetWidth; r.el.classList.add("flash");
  if (hadFocus && document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
}

// ----- Actions -----
async function act(r, kind, extra = {}) {
  if (!r || r.busy || r.gone) return;
  // Ignored rows stay ignored unless assigned; "ignore" just moves on.
  if (kind === "ignore" && r.key.startsWith("h:")) { skip(r); return; }
  const faceIDs = actionFaces(r);
  if (!faceIDs.length) { rowErr(r, "No faces checked."); return; }
  let path, body;
  switch (kind) {
    case "assign": path = "/api/faces/assign"; body = { faceIDs, personID: extra.personID }; break;
    case "new": path = "/api/faces/new-person"; body = { faceIDs, name: extra.name }; break;
    case "ignore": path = "/api/faces/ignore"; body = { faceIDs }; break;
    case "reject": path = "/api/faces/reject"; body = { faceIDs, personID: extra.personID }; break;
    case "exclude": path = "/api/people/exclude-faces"; body = { personID: extra.personID, faceIDs: [extra.faceID], rowKey: r.key }; break;
    default: return;
  }
  if (r.key.startsWith("h:")) body.rowKey = r.key;
  rowErr(r, ""); setBusy(r, true); hidePop(); F.inflight++;
  try {
    const res = await api(path, body);
    if (kind === "new" && res.personID) addLocalPerson({ id: res.personID, name: extra.name, hidden: false, faceCount: faceIDs.length, avatarFaceID: faceIDs[0] });
    toast(res.message || "Saved", { undo: true, res });
    setBusy(r, false);
    const keepRow = kind === "reject" || kind === "exclude";
    if (res.row) replaceRow(r, res.row);
    else if (!keepRow || res.row === null) removeRow(r);
    if (kind === "reject" || kind === "exclude") { /* row stays active */ }
    refreshStateSoon();
  } catch (err) {
    setBusy(r, false);
    rowErr(r, `Error: ${err.message}`);
    toast(err.message, { error: true });
  } finally { F.inflight--; }
}
function sugAct(r, i, kind) {
  const s = (r.data.suggestions || [])[i];
  if (!s) { rowErr(r, `No suggestion ${i + 1}.`); return; }
  if (kind === "exclude") {
    if (!s.bestFaceID) return;
    act(r, "exclude", { personID: s.personID, faceID: s.bestFaceID });
  } else act(r, kind, { personID: s.personID, name: s.name });
}
function skip(r) {
  r.el.classList.add("skipped");
  const i = R.rows.indexOf(r);
  if (i === R.rows.length - 1 && !R.done) { loadRows().then(() => move(1)); return; }
  move(1);
}
function toggleExpand(r, force) {
  r.expanded = force ?? !r.expanded;
  if (!r.expanded) { r.unchecked.clear(); r.lastIdx = null; }
  r.el.classList.toggle("expanded", r.expanded);
  const wrap = r.el.querySelector(".fr-grid-wrap");
  wrap.classList.toggle("hidden", !r.expanded);
  if (r.expanded) renderGrid(r); else wrap.innerHTML = "";
  r.el.querySelector(".fr-expand-btn").innerHTML = `${r.expanded ? "Collapse" : "All faces"} <kbd>E</kbd>`;
  updateScope(r);
}
function setChecked(r, idxs, on) {
  const ids = r.data.faceIDs || [];
  for (const i of idxs) {
    const id = ids[i]; if (id === undefined) continue;
    if (on) r.unchecked.delete(id); else r.unchecked.add(id);
    const el = r.el.querySelector(`.gf[data-idx="${i}"]`);
    if (el) { el.classList.toggle("off", !on); el.querySelector("input").checked = on; }
  }
  updateScope(r);
}

rowsEl.addEventListener("mousedown", (e) => {
  const rowEl = e.target.closest(".fr"); if (!rowEl || !rowEl._row) return;
  if (e.target.closest("button")) e.preventDefault(); // buttons must not keep focus (Space = skip)
  if (e.target.closest(".gf")) e.preventDefault();    // no text selection on shift-click
  setActive(rowEl._row, false);
});
rowsEl.addEventListener("click", (e) => {
  const rowEl = e.target.closest(".fr"); if (!rowEl || !rowEl._row) return;
  const r = rowEl._row;
  setActive(r, false);
  const b = e.target.closest("[data-act]");
  if (b) {
    const a = b.dataset.act;
    if (a === "reject" || a === "exclude") { e.stopPropagation(); if (!r.busy) sugAct(r, Number(b.dataset.i), a); }
    else if (a === "new") openNew(r);
    else if (a === "new-ok") submitNew(r);
    else if (a === "new-cancel") closeNew(r);
    else if (a === "ignore") act(r, "ignore");
    else if (a === "skip") skip(r);
    else if (a === "expand") toggleExpand(r);
    else if (a === "check-all") setChecked(r, (r.data.faceIDs || []).map((_, i) => i), true);
    else if (a === "check-none") setChecked(r, (r.data.faceIDs || []).map((_, i) => i), false);
    else if (a === "check-invert") {
      const ids = r.data.faceIDs || [];
      const off = ids.map((id, i) => (r.unchecked.has(id) ? i : -1)).filter((i) => i >= 0);
      const on = ids.map((id, i) => (r.unchecked.has(id) ? -1 : i)).filter((i) => i >= 0);
      setChecked(r, on, false); setChecked(r, off, true);
    } else if (a === "more-faces") { r.shown += GRID_PAGE * 2; renderGrid(r); updateScope(r); }
    return;
  }
  const card = e.target.closest(".sug");
  if (card && !r.busy) { sugAct(r, Number(card.dataset.i), "assign"); return; }
  const gf = e.target.closest(".gf");
  if (gf) {
    const i = Number(gf.dataset.idx);
    const id = (r.data.faceIDs || [])[i];
    const on = r.unchecked.has(id); // toggle target state
    if (e.shiftKey && r.lastIdx !== null) {
      const [a, z] = [Math.min(r.lastIdx, i), Math.max(r.lastIdx, i)];
      setChecked(r, Array.from({ length: z - a + 1 }, (_, k) => a + k), on);
    } else setChecked(r, [i], on);
    r.lastIdx = i;
  }
});

// ----- Toolbar -----
function initToolbar() {
  const src = $("fSource"), sortSel = $("fSort"), mf = $("fMinFaces"), blur = $("fBlur"), score = $("fScore");
  src.value = opts.source; sortSel.value = opts.sort; mf.value = String(opts.minFaces);
  blur.value = String(sliderFromBlur(opts.minBlur)); score.value = String(opts.minScore);
  const showVals = () => {
    $("fBlurVal").textContent = String(Math.round(blurFromSlider(blur.value)));
    $("fScoreVal").textContent = Number(score.value).toFixed(2);
  };
  showVals();
  const apply = (el) => {
    // Reviewing ignored groups is about finding matches, so start with the likeliest.
    if (el === src && src.value === "ignored") sortSel.value = "confidence";
    opts.source = src.value; opts.sort = sortSel.value; opts.minFaces = Number(mf.value);
    opts.minBlur = Math.round(blurFromSlider(blur.value)); opts.minScore = Number(score.value);
    saveOpts();
    el.blur();
    $("fBulk").disabled = reviewIgnored() || !(F.state && F.state.ready);
    if (F.state && F.state.ready) loadRows(true); else R.needLoad = true;
  };
  for (const el of [src, sortSel, mf, blur, score]) el.addEventListener("change", () => apply(el));
  blur.addEventListener("input", showVals); score.addEventListener("input", showVals);
  $("fRecluster").addEventListener("click", async (e) => {
    e.currentTarget.blur();
    try {
      await api("/api/faces/recluster", {});
      if (F.state) setState({ ...F.state, ready: false, message: "Regrouping …" });
      R.needLoad = true;
      toast("Faces are being regrouped …");
      schedulePoll();
    } catch (err) { toast(err.message, { error: true }); }
  });
  $("fBulk").addEventListener("click", (e) => { e.currentTarget.blur(); bulkIgnoreSingles(); });
}
initToolbar();

async function bulkIgnoreSingles() {
  // maxFaces counts all faces of a row, so no hidden (filtered) faces get ignored along.
  const o = { ...opts, source: "open", minFaces: 1, maxFaces: 1 };
  const filt = `sharpness ≥ ${Math.round(o.minBlur)}, detection ≥ ${o.minScore.toFixed(2)}`;
  const m = modal({ title: "Ignore single faces?", body: `<p class="muted">Searching for groups with only one face (${esc(filt)}) …</p>`, okText: "Ignore", danger: true, okDisabled: true });
  const keys = [];
  let offset = 0;
  try {
    for (;;) {
      const res = await api(`/api/faces/rows?${rowParams(offset, 500, o)}`);
      if (m.closed) return;
      const rows = res.rows || [];
      for (const row of rows) if (row.faceCount === 1) keys.push(row.key);
      offset += rows.length;
      m.setBody(`<p class="muted">Searching groups … ${nf(offset)} / ${nf(res.total)} · ${plural(keys.length, "single face", "single faces")} found</p>`);
      if (!rows.length || offset >= res.total) break;
    }
  } catch (err) { if (!m.closed) { m.setError(err.message); m.hideOk(); } return; }
  if (m.closed) return;
  if (!keys.length) { m.setBody(`<p>No single faces found with the current filters (${esc(filt)}).</p>`); m.hideOk(); return; }
  m.setBody(`<p><b>${plural(keys.length, "single face", "single faces")}</b> (${esc(filt)}, regardless of "Min. faces") will be ignored.</p>
    <p class="muted">They'll be grouped into one ignored person and won't be suggested again. This can be undone with "Undo" (Z).</p>`);
  m.setOkText(`Ignore ${nf(keys.length)}`);
  m.setOk(true, async () => {
    F.inflight++;
    try {
      const res = await api("/api/faces/ignore-rows", { keys });
      toast(res.message || `${nf(res.count ?? keys.length)} ignored`, { undo: true, res });
      for (const k of keys) { const r = R.byKey.get(k); if (r) removeRow(r); }
      refreshStateSoon();
    } finally { F.inflight--; }
  });
}

// ----- Undo -----
async function undo() {
  if (F.undoBusy) return;
  if (F.inflight > 0) { toast("Please wait a moment – an action is still saving."); return; }
  if (F.state && Array.isArray(F.state.undo) && F.state.undo.length === 0) { toast("Nothing to undo."); return; }
  F.undoBusy = true;
  toast("Undoing …", { ms: 20000 });
  try {
    const res = await api("/api/faces/undo", {});
    toast(res.message || "Undone");
    await refreshState();
    if (F.view === "faces") await reloadAround(res.restoredKeys || []);
    else { F.rowsDirty = true; if (F.view === "people") await renderPeople(true, { reloadDetail: true }); }
  } catch (err) { toast(err.message, { error: true }); }
  finally { F.undoBusy = false; }
}
// Re-fetch the rows up to (a bit past) the current position and keep the active row sensible:
// prefer a restored row, then the previously active one, else the same index.
async function reloadAround(restoredKeys) {
  const prevKey = R.active ? R.active.key : null;
  const prevIdx = R.active ? R.rows.indexOf(R.active) : 0;
  const limit = Math.min(500, Math.max(PAGE_ROWS, R.rows.length + restoredKeys.length + 5));
  R.gen++; const gen = R.gen;
  R.loading = true; renderMore();
  try {
    const res = await api(`/api/faces/rows?${rowParams(0, limit)}`);
    if (gen !== R.gen) return;
    R.rows = []; R.byKey.clear(); R.skew = 0; R.active = null; R.err = ""; R.needLoad = false;
    rowsEl.innerHTML = "";
    R.total = res.total || 0;
    appendRows(res.rows || []);
    R.done = !(res.rows || []).length || R.rows.length >= R.total;
    const pick = restoredKeys.map((k) => R.byKey.get(k)).find(Boolean) || (prevKey && R.byKey.get(prevKey)) ||
      R.rows[Math.min(prevIdx, R.rows.length - 1)];
    if (pick) setActive(pick, true);
  } catch (err) { if (gen === R.gen) R.err = err.message; }
  finally { if (gen === R.gen) { R.loading = false; renderMore(); renderSummary(); } }
}

// ----- Keyboard (Faces) -----
function facesKey(e) {
  const k = e.key, lk = k.length === 1 ? k.toLowerCase() : k;
  if (k === "ArrowDown" || lk === "j") { e.preventDefault(); move(1); return; }
  if (k === "ArrowUp" || lk === "k") { e.preventDefault(); move(-1); return; }
  if (lk === "z" && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (k === "Escape") { hidePop(); if (R.active && R.active.expanded) toggleExpand(R.active, false); return; }
  const r = R.active;
  if (!r) return;
  const dm = /^(?:Digit|Numpad)([1-5])$/.exec(e.code || "");
  if (dm) {
    e.preventDefault();
    if (r.busy) return;
    const i = Number(dm[1]) - 1;
    sugAct(r, i, e.altKey ? "exclude" : e.shiftKey ? "reject" : "assign");
    return;
  }
  if (e.altKey) return;
  if (k === " " || k === "Spacebar") { e.preventDefault(); if (!r.busy) skip(r); return; }
  if (r.busy) { if ("nie/".includes(lk)) e.preventDefault(); return; }
  if (lk === "n") { e.preventDefault(); openNew(r); }
  else if (lk === "i") { e.preventDefault(); act(r, "ignore"); }
  else if (lk === "e") { e.preventDefault(); toggleExpand(r); if (r.expanded) ensureVisible(r); }
  else if (k === "/") { e.preventDefault(); ensureVisible(r); r.el.querySelector(".fr-q").focus(); }
}

// =====================================================================
// People view
// =====================================================================
const P = { detail: null, person: null, sort: "outlier", faces: [], shown: 0, sel: new Set(), lastIdx: null,
  listShown: 240, hiddenShown: 120, sig: "", loadGen: 0, loading: false };
$("pShowHidden").checked = !!load(":faces:showHidden", false);
$("pSearch").addEventListener("input", () => { P.listShown = 240; renderPeople(true); });
$("pSearch").addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Escape") { if ($("pSearch").value) { $("pSearch").value = ""; renderPeople(true); } else $("pSearch").blur(); }
  else if (e.key === "Enter") { const first = $("pGrid").querySelector(".pc"); if (first) openPerson(first.dataset.pid); }
});
$("pShowHidden").addEventListener("change", () => { store(":faces:showHidden", $("pShowHidden").checked); $("pShowHidden").blur(); renderPeople(true); });

function avatarHTML(p, cls) {
  return p.avatarFaceID ? faceImg(p.avatarFaceID, cls) : `<div class="${cls} f-noface">${esc(initials(p.name))}</div>`;
}
function personCard(p) {
  return `<div class="pc ${p.hidden ? "hid" : ""}" data-pid="${esc(p.id)}" title="Open ${esc(personName(p))}">
    ${avatarHTML(p, "pc-av")}
    <div class="pc-name">${esc(personName(p))}</div>
    <div class="pc-count muted">${plural(p.faceCount || 0, "face", "faces")}</div>
    ${p.hidden ? `<button data-act="unhide" data-pid="${esc(p.id)}">No longer ignored</button>` : ""}
  </div>`;
}

// force=false: only re-render when the people data actually changed (called from polling).
async function renderPeople(force, { reloadDetail = false } = {}) {
  if (P.detail) {
    $("pList").classList.add("hidden"); $("pDetail").classList.remove("hidden");
    if (reloadDetail) {
      const p = people().byId.get(P.detail);
      if (!p) { closePerson(); return; }
      await loadPersonFaces();
    }
    return;
  }
  $("pList").classList.remove("hidden"); $("pDetail").classList.add("hidden");
  const all = (F.state && F.state.people) || [];
  const q = norm($("pSearch").value);
  const showHidden = $("pShowHidden").checked;
  const sig = JSON.stringify([q, showHidden, P.listShown, P.hiddenShown, all.map((p) => [p.id, p.name, p.faceCount, p.avatarFaceID, p.hidden])]);
  if (!force && sig === P.sig) return;
  P.sig = sig;
  const match = (p) => !q || norm(p.name).includes(q);
  const vis = people().visible.filter(match);
  const hid = all.filter((p) => p.hidden && match(p)).sort((a, b) => (b.faceCount || 0) - (a.faceCount || 0));
  $("pCount").textContent = `${plural(vis.length, "person", "people")}${showHidden ? ` · ${nf(hid.length)} ignored` : ""}`;
  $("pGrid").innerHTML = vis.slice(0, P.listShown).map(personCard).join("") ||
    `<div class="card muted">${F.state ? (q ? "No person found." : "No people yet.") : "Loading …"}</div>`;
  $("pGridMore").innerHTML = vis.length > P.listShown ? `<button data-more="people">Show ${nf(vis.length - P.listShown)} more</button>` : "";
  $("pHiddenSec").innerHTML = showHidden
    ? `<h3 class="p-sec">Ignored (${nf(hid.length)})</h3><div class="p-grid">${hid.slice(0, P.hiddenShown).map(personCard).join("") || `<div class="muted">No ignored people.</div>`}</div>
       ${hid.length > P.hiddenShown ? `<button data-more="hidden">Show ${nf(hid.length - P.hiddenShown)} more</button>` : ""}`
    : "";
}
$("pList").addEventListener("click", async (e) => {
  const more = e.target.closest("[data-more]");
  if (more) { if (more.dataset.more === "people") P.listShown += 480; else P.hiddenShown += 240; renderPeople(true); return; }
  const un = e.target.closest('[data-act="unhide"]');
  if (un) {
    e.stopPropagation(); un.disabled = true;
    try {
      const res = await api("/api/people/unhide", { personID: un.dataset.pid });
      patchLocalPerson(un.dataset.pid, { hidden: false });
      toast(res.message || "No longer ignored", { undo: true, res });
      F.rowsDirty = true; renderPeople(true); refreshStateSoon();
    } catch (err) { un.disabled = false; toast(err.message, { error: true }); }
    return;
  }
  const card = e.target.closest(".pc");
  if (card) openPerson(card.dataset.pid);
});

// ----- Person detail -----
export function openPerson(id) {
  P.detail = id; P.sel.clear(); P.lastIdx = null; P.faces = []; P.shown = 0; P.person = people().byId.get(id) || null;
  hidePop();
  $("pList").classList.add("hidden"); $("pDetail").classList.remove("hidden");
  renderDetailHead();
  window.scrollTo(0, 0);
  loadPersonFaces();
}
function closePerson() {
  P.detail = null; P.person = null; P.faces = []; P.sel.clear();
  $("pDetail").innerHTML = "";
  renderPeople(true);
}
function curPerson() { return people().byId.get(P.detail) || P.person || { id: P.detail, name: "", faceCount: 0 }; }

function renderDetailHead() {
  const p = curPerson();
  $("pDetail").innerHTML = `
    <div class="pd-head">
      <button data-act="back" title="Back (Esc)">← All people</button>
      ${avatarHTML(p, "pd-av")}
      <div class="pd-title">
        <div class="pd-name-row"><h2 class="pd-name">${esc(personName(p))}</h2>
          <button data-act="rename" class="pd-small">Rename</button></div>
        <div class="pd-rename hidden"><input class="pd-rename-in" type="text" autocomplete="off" spellcheck="false"><button data-act="rename-ok" class="primary">Save</button><button data-act="rename-cancel">Cancel</button></div>
        <div class="muted pd-sub">${plural(p.faceCount || P.faces.length, "face", "faces")}${p.hidden ? " · ignored" : ""}</div>
      </div>
      <span class="grow"></span>
      <div class="tabs pd-sort">
        <button data-sort="outlier" class="${P.sort === "outlier" ? "on" : ""}" title="Faces that fit the person least, first – helps you find wrong assignments">Worst fit first</button>
        <button data-sort="recent" class="${P.sort === "recent" ? "on" : ""}">Newest first</button>
      </div>
      ${p.hidden ? `<button data-act="unhide">No longer ignored</button>` : ""}
      <button data-act="merge">Merge with another person…</button>
    </div>
    <p class="muted pd-hint">Click selects, <kbd>⇧</kbd>-click selects a range, <kbd>⌘</kbd>/<kbd>Ctrl</kbd>+<kbd>A</kbd> selects all. The number in the bottom right is the distance to the person's average (higher = fits worse).</p>
    <div class="pd-grid" id="pdGrid"><div class="muted">Loading faces …</div></div>
    <div id="pdMore"></div>
    <div class="pd-bar">
      <span class="pd-selinfo grow"></span>
      <button data-act="exclude-faces" title="Right person, but too blurry/atypical: the photo stays with the person, but the face no longer counts for suggestions.">Exclude from matching</button>
      <button data-act="remove-faces" class="danger" title="Wrong face: removed from the person and no longer suggested to them (Del)">Not this person <kbd>Del</kbd></button>
      <button data-act="avatar" title="Use the selected face as the profile picture">Set as profile picture</button>
      <button data-act="sel-clear">Clear selection <kbd>Esc</kbd></button>
    </div>`;
  updateSelBar();
}
async function loadPersonFaces() {
  const id = P.detail; const gen = ++P.loadGen;
  P.loading = true;
  try {
    const res = await api(`/api/people/${enc(id)}/faces?sort=${P.sort}`);
    if (gen !== P.loadGen || P.detail !== id) return;
    if (res.person) P.person = res.person;
    P.faces = res.faces || [];
    P.sel.clear(); P.lastIdx = null;
    P.shown = Math.min(P.faces.length, 300);
    renderDetailHead();
    renderFaceGrid();
  } catch (err) {
    if (gen === P.loadGen && $("pdGrid")) $("pdGrid").innerHTML = `<div class="err">Error: ${esc(err.message)}</div>`;
  } finally { if (gen === P.loadGen) P.loading = false; }
}
function pfHTML(f, i) {
  const d = typeof f.distance === "number" ? f.distance : null;
  const warn = d !== null && d > 0.55 ? "bad" : d !== null && d > 0.4 ? "meh" : "";
  return `<div class="pf ${P.sel.has(f.faceID) ? "sel" : ""}" data-idx="${i}">
    ${faceImg(f.faceID)}<span class="pf-check">✓</span>
    ${d !== null ? `<span class="pf-d ${warn}">${d.toFixed(2)}</span>` : ""}</div>`;
}
function renderFaceGrid() {
  const grid = $("pdGrid"); if (!grid) return;
  grid.innerHTML = P.faces.slice(0, P.shown).map(pfHTML).join("") || `<div class="muted">No faces.</div>`;
  renderFaceMore();
  updateSelBar();
}
function renderFaceMore() {
  const more = $("pdMore"); if (!more) return;
  more.innerHTML = P.faces.length > P.shown ? `<button data-act="more">Show ${nf(P.faces.length - P.shown)} more faces</button>` : "";
  if (more.firstElementChild && "IntersectionObserver" in window) {
    const io = new IntersectionObserver((ents) => { if (ents.some((x) => x.isIntersecting)) { io.disconnect(); showMoreFaces(); } }, { rootMargin: "800px" });
    io.observe(more.firstElementChild);
  }
}
function showMoreFaces() {
  const grid = $("pdGrid"); if (!grid) return;
  const from = P.shown; P.shown = Math.min(P.faces.length, P.shown + 300);
  grid.insertAdjacentHTML("beforeend", P.faces.slice(from, P.shown).map((f, k) => pfHTML(f, from + k)).join(""));
  renderFaceMore();
}
function updateSelBar() {
  const bar = $("pDetail").querySelector(".pd-bar"); if (!bar) return;
  const n = P.sel.size;
  bar.querySelector(".pd-selinfo").textContent = n ? `${plural(n, "face", "faces")} selected` : "Click faces to select them";
  bar.querySelector('[data-act="remove-faces"]').disabled = !n;
  bar.querySelector('[data-act="exclude-faces"]').disabled = !n;
  bar.querySelector('[data-act="avatar"]').disabled = n !== 1;
  bar.querySelector('[data-act="sel-clear"]').disabled = !n;
  bar.classList.toggle("has-sel", n > 0);
}
function selectIdx(idxs, on) {
  for (const i of idxs) {
    const f = P.faces[i]; if (!f) continue;
    if (on) P.sel.add(f.faceID); else P.sel.delete(f.faceID);
    const el = $("pdGrid").querySelector(`.pf[data-idx="${i}"]`);
    if (el) el.classList.toggle("sel", on);
  }
  updateSelBar();
}
function clearSel() { P.sel.clear(); for (const el of $("pdGrid").querySelectorAll(".pf.sel")) el.classList.remove("sel"); updateSelBar(); }

async function detailAction(kind) {
  const p = curPerson();
  const ids = [...P.sel];
  if (kind !== "avatar" && !ids.length) return;
  const bar = $("pDetail").querySelector(".pd-bar");
  bar.classList.add("busy"); F.inflight++;
  try {
    let res;
    if (kind === "remove") res = await api("/api/people/remove-faces", { personID: p.id, faceIDs: ids });
    else if (kind === "exclude") res = await api("/api/people/exclude-faces", { personID: p.id, faceIDs: ids });
    else if (kind === "avatar") {
      if (ids.length !== 1) return;
      res = await api("/api/people/avatar", { personID: p.id, faceID: ids[0] });
      patchLocalPerson(p.id, { avatarFaceID: ids[0] });
      if (P.person) P.person = { ...P.person, avatarFaceID: ids[0] };
    }
    toast(res.message || "Saved", { undo: true, res });
    if (kind === "remove" || kind === "exclude") {
      const gone = new Set(ids);
      P.faces = P.faces.filter((f) => !gone.has(f.faceID));
      P.shown = Math.min(P.faces.length, Math.max(P.shown - ids.length, Math.min(300, P.faces.length)));
      P.sel.clear(); P.lastIdx = null;
      const cnt = Math.max(0, (p.faceCount || 0) - ids.length);
      patchLocalPerson(p.id, { faceCount: cnt });
      if (P.person) P.person = { ...P.person, faceCount: cnt };
      F.rowsDirty = true;
      const y = window.scrollY;
      renderDetailHead(); renderFaceGrid();
      window.scrollTo(0, y);
    } else { P.sel.clear(); renderDetailHead(); renderFaceGrid(); }
    refreshStateSoon();
  } catch (err) { toast(err.message, { error: true }); }
  finally { F.inflight--; const b = $("pDetail").querySelector(".pd-bar"); if (b) b.classList.remove("busy"); }
}

function startRename() {
  const d = $("pDetail");
  d.querySelector(".pd-name-row").classList.add("hidden");
  const box = d.querySelector(".pd-rename"); box.classList.remove("hidden");
  const inp = box.querySelector("input"); inp.value = curPerson().name || ""; inp.focus(); inp.select();
  inp.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); saveRename(); }
    else if (e.key === "Escape") { e.preventDefault(); renderDetailHead(); renderFaceGrid(); }
  });
}
async function saveRename() {
  const p = curPerson();
  const name = $("pDetail").querySelector(".pd-rename-in").value.trim();
  if (!name) { toast("Name can't be empty.", { error: true }); return; }
  if (name === p.name) { renderDetailHead(); renderFaceGrid(); return; }
  try {
    const res = await api("/api/people/rename", { personID: p.id, name });
    patchLocalPerson(p.id, { name });
    if (P.person) P.person = { ...P.person, name };
    toast(res.message || "Renamed", { undo: true, res });
    F.rowsDirty = true;
    renderDetailHead(); renderFaceGrid(); refreshStateSoon();
  } catch (err) { toast(err.message, { error: true }); }
}

function startMerge() {
  const from = curPerson();
  let target = null;
  const body = h(`<div>
    <p>All faces of <b>${esc(personName(from))}</b> (${plural(from.faceCount || 0, "face", "faces")}) will be moved to the chosen person. "${esc(personName(from))}" will then disappear.</p>
    <div class="f-search"><input class="pm-in" type="text" placeholder="Search target person…" autocomplete="off" spellcheck="false" style="width:100%"><div class="f-dd hidden"></div></div>
    <div class="pm-target muted" style="margin-top:10px">No target person chosen yet.</div></div>`);
  const m = modal({ title: "Merge with another person", body, okText: "Merge", danger: true, okDisabled: true, wide: true });
  const inp = body.querySelector(".pm-in");
  attachPicker(inp, inp.nextElementSibling, {
    source: (v) => searchPeople(v, { exclude: from.id }),
    render: (p) => personItem(p),
    onPick: (p) => {
      target = p;
      inp.value = personName(p);
      body.querySelector(".pm-target").innerHTML = `<span class="pm-arrow">${esc(personName(from))} → <b>${esc(personName(p))}</b></span> · then ${plural((p.faceCount || 0) + (from.faceCount || 0), "face", "faces")}. <kbd>Enter</kbd> confirms.`;
      body.querySelector(".pm-target").classList.remove("muted");
      m.setOk(true);
      inp.blur();
    },
    onEsc: () => m.close(),
  });
  m.setOk(false, async () => {
    if (!target) return true;
    const res = await api("/api/people/merge", { fromID: from.id, intoID: target.id });
    toast(res.message || "Merged", { undo: true, res });
    F.rowsDirty = true;
    await refreshState();
    openPerson(target.id);
  });
  setTimeout(() => inp.focus(), 0);
}

$("pDetail").addEventListener("mousedown", (e) => {
  if (e.target.closest("button") || e.target.closest(".pf")) e.preventDefault();
});
$("pDetail").addEventListener("click", async (e) => {
  const sortB = e.target.closest("[data-sort]");
  if (sortB) { if (P.sort !== sortB.dataset.sort) { P.sort = sortB.dataset.sort; renderDetailHead(); $("pdGrid").innerHTML = `<div class="muted">Loading faces …</div>`; loadPersonFaces(); } return; }
  const b = e.target.closest("[data-act]");
  if (b) {
    const a = b.dataset.act;
    if (a === "back") closePerson();
    else if (a === "rename") startRename();
    else if (a === "rename-ok") saveRename();
    else if (a === "rename-cancel") { renderDetailHead(); renderFaceGrid(); }
    else if (a === "merge") startMerge();
    else if (a === "remove-faces") detailAction("remove");
    else if (a === "exclude-faces") detailAction("exclude");
    else if (a === "avatar") detailAction("avatar");
    else if (a === "sel-clear") clearSel();
    else if (a === "more") showMoreFaces();
    else if (a === "unhide") {
      try {
        const res = await api("/api/people/unhide", { personID: P.detail });
        patchLocalPerson(P.detail, { hidden: false });
        toast(res.message || "No longer ignored", { undo: true, res });
        F.rowsDirty = true; renderDetailHead(); renderFaceGrid(); refreshStateSoon();
      } catch (err) { toast(err.message, { error: true }); }
    }
    return;
  }
  const pf = e.target.closest(".pf");
  if (pf) {
    const i = Number(pf.dataset.idx);
    const f = P.faces[i]; if (!f) return;
    if (e.shiftKey && P.lastIdx !== null) {
      const [a, z] = [Math.min(P.lastIdx, i), Math.max(P.lastIdx, i)];
      selectIdx(Array.from({ length: z - a + 1 }, (_, k) => a + k), true);
    } else selectIdx([i], !P.sel.has(f.faceID));
    P.lastIdx = i;
  }
});

function peopleKey(e) {
  const k = e.key, lk = k.length === 1 ? k.toLowerCase() : k;
  if (lk === "z" && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (!P.detail) {
    if (k === "/") { e.preventDefault(); $("pSearch").focus(); }
    return;
  }
  if (k === "Escape") { e.preventDefault(); hidePop(); if (P.sel.size) clearSel(); else closePerson(); }
  else if ((k === "Delete" || k === "Backspace") && P.sel.size) { e.preventDefault(); detailAction("remove"); }
}

// ---------- Global keyboard dispatch ----------
document.addEventListener("keydown", (e) => {
  if (!F.view) return;
  if (F.modal) {
    if (e.key === "Escape") { e.preventDefault(); F.modal.close(); }
    else if (e.key === "Enter" && !isTextInput(e.target)) { e.preventDefault(); F.modal.ok(); }
    return;
  }
  if (isTextInput(e.target)) return; // inputs handle Enter/Esc/arrows themselves
  const t = e.target;
  if (t && (t.tagName === "SELECT" || (t.tagName === "INPUT" && t.type === "range")) && /^Arrow/.test(e.key)) return;
  // Cmd/Ctrl+A selects all faces in the person detail; other modified keys belong to the browser.
  if ((e.metaKey || e.ctrlKey) && F.view === "people" && P.detail && e.key.toLowerCase() === "a") {
    e.preventDefault(); selectIdx(P.faces.map((_, i) => i).slice(0, P.shown), true); return;
  }
  if (e.metaKey || e.ctrlKey) return;
  if (t && t !== document.body && (t.tagName === "BUTTON" || t.tagName === "SELECT" || t.tagName === "INPUT")) t.blur(); // Space must not click a focused button
  if (F.view === "faces") facesKey(e);
  else peopleKey(e);
});

// In case the view was shown before this script finished loading.
for (const v of ["faces", "people"]) if (!$(v).classList.contains("hidden")) enterView(v);

// Test hook (harmless in production).
window.__enteFaces = { F, R, P, opts };
