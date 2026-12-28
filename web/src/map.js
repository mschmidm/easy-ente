// Map: all people on a 2D map. People who are often on the same photos end up close together
// (force-directed layout of the co-occurrence graph); colours mark circles of people (Louvain).
import Graph from "graphology";
import forceAtlas2 from "graphology-layout-forceatlas2";
import noverlap from "graphology-layout-noverlap";
import louvain from "graphology-communities-louvain";
import Sigma from "sigma";
import { animateNodes } from "sigma/utils";
import { createNodeImageProgram } from "@sigma/node-image";
import { TOKEN, $, api, esc, fmtDate, load, store } from "./core.js";
import { goTo } from "./nav.js";
import { openPerson } from "./faces.js";

const enc = encodeURIComponent;
const faceURL = (id) => `/api/face/${enc(id)}?t=${TOKEN}`;
const thumbURL = (id) => `/api/thumb/${enc(id)}?t=${TOKEN}`;
const nf = (n) => Number(n || 0).toLocaleString("en-US");
const personName = (p) => (p && p.name && p.name.trim()) || "Unnamed";
const PALETTE = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#42d4f4", "#f032e6", "#bfef45",
  "#469990", "#9a6324", "#800000", "#808000", "#000075", "#fabed4", "#ffd8b1", "#aaffc3", "#dcbeff"];

// Settings (persisted).
const opts = Object.assign({ mode: "relative", minShared: 2, hideLonely: true }, load(":map:opts", {}));
const saveOpts = () => store(":map:opts", opts);

const M = {
  data: null,        // /api/people/graph
  sig: "",           // data signature, to rebuild only when something changed
  byId: new Map(),   // person id → node data
  pairs: new Map(),  // person id → [{other, together, rel}] (all edges, unfiltered)
  graph: null,
  sigma: null,
  hovered: null,
  selected: null,
  pair: null,        // other person whose shared photos are shown
  retryT: null,
  active: false,
};

// ---------- Skeleton ----------
$("map").innerHTML = `<div class="m-wrap">
  <div class="m-stage" id="mStage"></div>
  <div class="m-tools">
    <input id="mSearch" type="search" placeholder="Search person… (/)" list="mNames" autocomplete="off" spellcheck="false">
    <datalist id="mNames"></datalist>
    <label title="Relative: share of shared photos out of both people's photos – so it doesn't all stick to the people with the most photos. Absolute: number of shared photos.">Closeness
      <select id="mMode"><option value="relative">relative</option><option value="absolute">absolute</option></select>
    </label>
    <label title="Ignore connections with fewer shared photos">Min. shared
      <select id="mMin">${[1, 2, 3, 5, 10, 20].map((n) => `<option value="${n}">${n}</option>`).join("")}</select>
    </label>
    <label title="Hide people without a (visible) connection"><input type="checkbox" id="mLonely"> Connected only</label>
    <button id="mRelayout" title="Recompute layout">Rearrange</button>
  </div>
  <aside class="m-panel" id="mPanel"></aside>
  <div class="m-status card hidden" id="mStatus"><div class="f-spinner"></div><div class="m-status-msg"></div></div>
</div>
<div class="modal lightbox hidden" id="mLightbox"><div><img alt=""><div class="m-lb-info"></div></div></div>`;

$("mMode").value = opts.mode;
$("mMin").value = String(opts.minShared);
$("mLonely").checked = opts.hideLonely;
$("mMode").addEventListener("change", () => { opts.mode = $("mMode").value; saveOpts(); rebuild(true); });
$("mMin").addEventListener("change", () => { opts.minShared = Number($("mMin").value); saveOpts(); rebuild(true); });
$("mLonely").addEventListener("change", () => { opts.hideLonely = $("mLonely").checked; saveOpts(); rebuild(true); });
$("mRelayout").addEventListener("click", () => rebuild(true, { shuffle: true }));

// The map fills the window below the sticky header.
const header = document.querySelector("header");
new ResizeObserver(() => document.documentElement.style.setProperty("--header-h", `${header.offsetHeight}px`)).observe(header);

// ---------- Loading ----------
function status(msg) {
  $("mStatus").classList.toggle("hidden", !msg);
  $("mStatus").querySelector(".m-status-msg").textContent = msg || "";
}

async function refresh() {
  clearTimeout(M.retryT);
  if (!M.active) return;
  let data;
  try {
    data = await api("/api/people/graph");
  } catch (err) {
    // 409 while the library syncs or faces are being grouped.
    status(/not ready/.test(err.message) ? "Preparing faces …" : `Error: ${err.message}`);
    M.retryT = setTimeout(refresh, 2000);
    return;
  }
  status(data.nodes.length ? "" : "No people yet – assign a few faces under \"Faces\" first.");
  const sig = JSON.stringify([data.nodes.map((n) => [n.id, n.name, n.avatarFaceID, n.photos]), data.edges.map((e) => [e.a, e.b, e.together])]);
  if (sig === M.sig) return;
  M.sig = sig;
  M.data = data;
  M.byId = new Map(data.nodes.map((n) => [n.id, n]));
  M.pairs = new Map(data.nodes.map((n) => [n.id, []]));
  for (const e of data.edges) {
    const a = M.byId.get(e.a), b = M.byId.get(e.b);
    const rel = e.together / Math.sqrt(a.photos * b.photos); // Ochiai: 1 = always together
    M.pairs.get(e.a).push({ other: e.b, together: e.together, rel });
    M.pairs.get(e.b).push({ other: e.a, together: e.together, rel });
  }
  for (const list of M.pairs.values()) list.sort((x, y) => y.together - x.together || y.rel - x.rel);
  $("mNames").innerHTML = data.nodes.map((n) => `<option value="${esc(personName(n))}">`).join("");
  if (M.selected && !M.byId.has(M.selected)) { M.selected = null; M.pair = null; }
  rebuild(false);
}

// ---------- Graph + layout ----------
// Stable pseudo-random start positions, so the same people give the same map.
function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function seeded(seed) {
  let t = seed >>> 0;
  return () => { t += 0x6d2b79f5; let r = Math.imul(t ^ (t >>> 15), 1 | t); r ^= r + Math.imul(r ^ (r >>> 7), 61 | r); return ((r ^ (r >>> 14)) >>> 0) / 4294967296; };
}

function buildGraph(shuffle) {
  const { nodes, edges } = M.data;
  const g = new Graph({ type: "undirected" });
  const maxPhotos = Math.max(1, ...nodes.map((n) => n.photos));
  const maxTogether = Math.max(1, ...edges.map((e) => e.together));
  const salt = shuffle ? Math.floor(Math.random() * 1e9) : 0;
  for (const n of nodes) {
    const rnd = seeded(hash(n.id) + salt);
    g.addNode(n.id, {
      x: rnd() * 100, y: rnd() * 100,
      size: 7 + 17 * Math.sqrt(n.photos / maxPhotos),
      label: personName(n),
      image: n.avatarFaceID ? faceURL(n.avatarFaceID) : undefined,
      type: n.avatarFaceID ? "image" : "circle",
      photos: n.photos,
    });
  }
  for (const e of edges) {
    if (e.together < opts.minShared) continue;
    const rel = e.together / Math.sqrt(M.byId.get(e.a).photos * M.byId.get(e.b).photos);
    const weight = opts.mode === "relative" ? rel : e.together / maxTogether;
    g.addEdge(e.a, e.b, { weight, together: e.together, size: 0.4 + 3.6 * weight });
  }
  if (opts.hideLonely) g.forEachNode((n) => { if (g.degree(n) === 0 && n !== M.selected) g.dropNode(n); });
  if (g.order === 0) return g;

  // Circles of people: Louvain communities, coloured by size.
  const comm = g.size ? louvain(g, { rng: seeded(42) }) : {};
  const counts = {};
  for (const c of Object.values(comm)) counts[c] = (counts[c] || 0) + 1;
  const rank = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  g.forEachNode((n) => {
    const c = comm[n];
    const big = c !== undefined && counts[c] > 1 && rank.indexOf(String(c)) < PALETTE.length;
    g.setNodeAttribute(n, "color", big ? PALETTE[rank.indexOf(String(c))] : "#9a9a9a");
  });

  forceAtlas2.assign(g, {
    iterations: 600,
    getEdgeWeight: "weight",
    settings: { ...forceAtlas2.inferSettings(g), edgeWeightInfluence: 1, gravity: 0.5, scalingRatio: 8, barnesHutOptimize: g.order > 300 },
  });
  // Push overlapping faces apart (sizes are in screen pixels, so use the graph's extent as scale).
  let minX = Infinity, maxX = -Infinity;
  g.forEachNode((_, a) => { minX = Math.min(minX, a.x); maxX = Math.max(maxX, a.x); });
  const scale = (maxX - minX || 1) / 900;
  noverlap.assign(g, { maxIterations: 200, inputReducer: (_, a) => ({ x: a.x, y: a.y, size: a.size * scale }), settings: { margin: 3 * scale, ratio: 1.1 } });
  return g;
}

// rebuild recomputes the graph from M.data; with animate, nodes glide from their old positions.
function rebuild(animate, { shuffle = false } = {}) {
  if (!M.data || !M.active) return;
  const g = buildGraph(shuffle);
  const old = M.graph;
  if (!M.sigma) { M.graph = g; createSigma(); renderPanel(); return; }
  if (animate && old) {
    const targets = {};
    g.forEachNode((n, a) => { targets[n] = { x: a.x, y: a.y }; if (old.hasNode(n)) { const o = old.getNodeAttributes(n); g.mergeNodeAttributes(n, { x: o.x, y: o.y }); } });
    M.graph = g;
    M.sigma.setGraph(g);
    animateNodes(g, targets, { duration: 700, easing: "quadraticInOut" });
  } else {
    M.graph = g;
    M.sigma.setGraph(g);
  }
  renderPanel();
}

// ---------- Rendering ----------
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
// Labels and hover boxes follow the page theme (the defaults are black on white).
function drawLabel(ctx, d, s) {
  if (!d.label) return;
  ctx.font = `${s.labelWeight} ${s.labelSize}px ${s.labelFont}`;
  const w = ctx.measureText(d.label).width;
  const x = d.x + d.size + 4, y = d.y + s.labelSize / 3;
  ctx.fillStyle = css("--map-label-bg");
  roundRect(ctx, x - 3, d.y - s.labelSize / 2 - 3, w + 6, s.labelSize + 6, 4); ctx.fill();
  ctx.fillStyle = css("--text");
  ctx.fillText(d.label, x, y);
}
function drawHover(ctx, d, s) {
  ctx.fillStyle = css("--panel");
  ctx.shadowBlur = 8; ctx.shadowColor = "rgba(0,0,0,.35)";
  ctx.beginPath(); ctx.arc(d.x, d.y, d.size + 3, 0, Math.PI * 2); ctx.fill();
  ctx.shadowBlur = 0;
  drawLabel(ctx, { ...d, label: d.photos ? `${d.label} · ${nf(d.photos)} photos` : d.label }, s);
}

// Nodes that are neither the focus nor one of its neighbours are drawn as small grey dots.
function focusSet() {
  const f = M.hovered || M.selected;
  if (!f || !M.graph.hasNode(f)) return null;
  const set = new Set(M.graph.neighbors(f)); set.add(f);
  if (M.selected && M.graph.hasNode(M.selected)) set.add(M.selected);
  return set;
}

function createSigma() {
  const ImageProgram = createNodeImageProgram({ padding: 0.14, size: { mode: "force", value: 128 }, drawLabel, drawHover, keepWithinCircle: true });
  M.sigma = new Sigma(M.graph, $("mStage"), {
    nodeProgramClasses: { image: ImageProgram },
    defaultDrawNodeLabel: drawLabel,
    defaultDrawNodeHover: drawHover,
    labelRenderedSizeThreshold: 12,
    labelDensity: 0.6,
    labelFont: getComputedStyle(document.body).fontFamily,
    labelSize: 12,
    labelWeight: "600",
    zIndex: true,
    stagePadding: 60,
    allowInvalidContainer: true, // the view may be hidden while a layout animation runs
    minCameraRatio: 0.05,
    maxCameraRatio: 4,
    nodeReducer: (n, d) => {
      const set = focusSet();
      const res = { ...d };
      if (n === M.selected) { res.highlighted = true; res.zIndex = 3; res.forceLabel = true; }
      if (set && !set.has(n)) { res.type = "circle"; res.color = css("--map-dim"); res.label = ""; res.size = Math.max(3, d.size * 0.45); res.zIndex = 0; res.image = undefined; }
      else if (set) { res.zIndex = Math.max(res.zIndex || 0, 2); res.forceLabel = true; }
      return res;
    },
    edgeReducer: (e, d) => {
      const res = { ...d, color: css("--map-edge") };
      const f = M.hovered || M.selected;
      if (f && M.graph.hasNode(f)) {
        if (!M.graph.hasExtremity(e, f)) res.hidden = true;
        else { res.color = css("--map-edge-on"); res.size = Math.max(1.2, d.size * 1.4); res.zIndex = 1; }
      }
      if (M.pair && M.selected && M.graph.hasEdge(M.selected, M.pair) && M.graph.edge(M.selected, M.pair) === e) { res.color = css("--accent"); res.size = Math.max(2.5, d.size * 1.8); }
      return res;
    },
  });
  M.sigma.on("enterNode", ({ node }) => { M.hovered = node; $("mStage").style.cursor = "pointer"; M.sigma.refresh({ skipIndexation: true }); });
  M.sigma.on("leaveNode", () => { M.hovered = null; $("mStage").style.cursor = ""; M.sigma.refresh({ skipIndexation: true }); });
  M.sigma.on("clickNode", ({ node }) => select(node === M.selected ? null : node));
  M.sigma.on("clickStage", () => select(null));
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => M.sigma && M.sigma.refresh());
}

function select(id, { focus = false } = {}) {
  M.selected = id; M.pair = null;
  if (id && !M.graph.hasNode(id) && opts.hideLonely) rebuild(false); // a lonely person was picked via search
  if (M.sigma) M.sigma.refresh({ skipIndexation: true });
  if (id && focus && M.sigma && M.graph.hasNode(id)) {
    const p = M.sigma.getNodeDisplayData(id);
    if (p) M.sigma.getCamera().animate({ x: p.x, y: p.y, ratio: Math.min(M.sigma.getCamera().ratio, 0.5) }, { duration: 500 });
  }
  renderPanel();
}

// ---------- Side panel ----------
const avatar = (p, cls) => p && p.avatarFaceID
  ? `<img class="${cls}" src="${esc(faceURL(p.avatarFaceID))}" alt="" loading="lazy">`
  : `<div class="${cls} m-noface">?</div>`;

function companionRow(c, max) {
  const o = M.byId.get(c.other);
  return `<button class="m-comp ${M.pair === c.other ? "on" : ""}" data-pair="${esc(c.other)}" title="Show shared photos">
    ${avatar(o, "m-av")}
    <span class="m-comp-name">${esc(personName(o))}</span>
    <span class="m-comp-bar"><i style="width:${Math.max(4, (100 * c.together) / max).toFixed(0)}%"></i></span>
    <span class="m-comp-n" title="${Math.round(c.rel * 100)} % relative">${nf(c.together)}</span>
  </button>`;
}

function renderPanel() {
  const el = $("mPanel");
  if (!M.data) { el.innerHTML = ""; return; }
  if (!M.selected) {
    const top = M.data.edges.slice(0, 12);
    el.innerHTML = `<div class="m-intro">
        <b>${nf(M.graph ? M.graph.order : 0)} people</b> · ${nf(M.graph ? M.graph.size : 0)} connections
        <p class="muted">People who are often together on photos are placed close together. Colours show groups that have a lot to do with each other. Click a person to see who they're seen with and how often.</p>
      </div>
      <h3>Most often together</h3>
      <div class="m-list">${top.map((e) => {
        const a = M.byId.get(e.a), b = M.byId.get(e.b);
        return `<button class="m-toppair" data-sel="${esc(e.a)}" data-pair="${esc(e.b)}">
          ${avatar(a, "m-av")}${avatar(b, "m-av m-av2")}
          <span class="m-comp-name">${esc(personName(a))} & ${esc(personName(b))}</span>
          <span class="m-comp-n">${nf(e.together)}</span></button>`;
      }).join("") || `<p class="muted">No shared photos yet.</p>`}</div>`;
    return;
  }
  const p = M.byId.get(M.selected);
  const comps = M.pairs.get(M.selected) || [];
  const max = Math.max(1, ...comps.map((c) => c.together));
  el.innerHTML = `<div class="m-person">
      ${avatar(p, "m-av-big")}
      <div><div class="m-name">${esc(personName(p))}</div><div class="muted">${nf(p.photos)} photos · with ${nf(comps.length)} people</div>
      <div class="m-actions"><button id="mOpenPerson">Person page</button><button id="mClose" title="Clear selection (Esc)">✕</button></div></div>
    </div>
    <div id="mTogether"></div>
    <h3>Together on photos with</h3>
    <div class="m-list">${comps.map((c) => companionRow(c, max)).join("") || `<p class="muted">Not on a photo with anyone else.</p>`}</div>`;
  if (M.pair) loadTogether();
}

async function loadTogether() {
  const a = M.selected, b = M.pair;
  const box = $("mTogether");
  box.innerHTML = `<h3>Shared photos with ${esc(personName(M.byId.get(b)))}</h3><p class="muted">Loading …</p>`;
  try {
    const res = await api(`/api/people/together?a=${enc(a)}&b=${enc(b)}`);
    if (M.selected !== a || M.pair !== b) return;
    box.innerHTML = `<h3>Shared photos with ${esc(personName(M.byId.get(b)))} <span class="muted">(${nf(res.files.length)})</span></h3>
      <div class="m-thumbs">${res.files.map((f) => `<img loading="lazy" src="${esc(thumbURL(f.id))}" data-file="${f.id}" title="${esc(f.title)} · ${esc(fmtDate(f.creationTime))}" alt="">`).join("")}</div>`;
  } catch (err) { box.innerHTML = `<p class="err">${esc(err.message)}</p>`; }
}

$("mPanel").addEventListener("click", (e) => {
  const t = e.target;
  if (t.closest("#mClose")) { select(null); return; }
  if (t.closest("#mOpenPerson")) { const id = M.selected; goTo("people"); openPerson(id); return; }
  const img = t.closest("[data-file]");
  if (img) { openPhoto(Number(img.dataset.file), img.title); return; }
  const btn = t.closest("[data-pair]");
  if (!btn) return;
  if (btn.dataset.sel) select(btn.dataset.sel, { focus: true });
  M.pair = M.pair === btn.dataset.pair ? null : btn.dataset.pair;
  if (M.sigma) M.sigma.refresh({ skipIndexation: true });
  renderPanel();
  if (M.pair) $("mTogether").scrollIntoView({ block: "nearest" });
});

// ---------- Photo viewer ----------
function openPhoto(id, info) {
  const lb = $("mLightbox"), img = lb.querySelector("img");
  img.src = thumbURL(id);
  lb.querySelector(".m-lb-info").textContent = `${info} – loading original …`;
  lb.classList.remove("hidden");
  const full = new Image();
  full.onload = () => { if (!lb.classList.contains("hidden") && img.src.includes(`/${id}?`)) { img.src = full.src; lb.querySelector(".m-lb-info").textContent = info; } };
  full.onerror = () => { lb.querySelector(".m-lb-info").textContent = `${info} – original can't be displayed, showing preview.`; };
  full.src = `/api/original/${id}?t=${TOKEN}`;
}
const closePhoto = () => { $("mLightbox").classList.add("hidden"); $("mLightbox").querySelector("img").removeAttribute("src"); };
$("mLightbox").addEventListener("click", closePhoto);

// ---------- Search + keys ----------
$("mSearch").addEventListener("change", () => {
  const q = $("mSearch").value.trim().toLowerCase();
  if (!q || !M.data) return;
  const hit = M.data.nodes.find((n) => personName(n).toLowerCase() === q) || M.data.nodes.find((n) => personName(n).toLowerCase().includes(q));
  if (hit) { select(hit.id, { focus: true }); $("mSearch").blur(); }
});
document.addEventListener("keydown", (e) => {
  if (!M.active || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target === $("mSearch")) { if (e.key === "Escape") $("mSearch").blur(); return; }
  if (e.key === "Escape") { if (!$("mLightbox").classList.contains("hidden")) closePhoto(); else if (M.pair) { M.pair = null; M.sigma.refresh({ skipIndexation: true }); renderPanel(); } else select(null); }
  else if (e.key === "/") { e.preventDefault(); $("mSearch").focus(); $("mSearch").select(); }
});

// ---------- View switching ----------
document.addEventListener("easy-ente:view", (e) => {
  const on = e.detail === "map";
  if (on === M.active) return;
  M.active = on;
  if (on) {
    status(M.data ? "" : "Loading people …");
    if (M.sigma) { M.sigma.resize(); M.sigma.refresh(); }
    refresh();
  }
  else { clearTimeout(M.retryT); closePhoto(); }
});
