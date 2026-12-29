// Map: all people on a 2D map. People who are often on the same photos end up close together
// (force-directed layout of the co-occurrence graph); colours mark circles of people (Louvain).
import Graph from "graphology";
import forceAtlas2 from "graphology-layout-forceatlas2";
import noverlap from "graphology-layout-noverlap";
import louvain from "graphology-communities-louvain";
import Sigma from "sigma";
import { animateNodes } from "sigma/utils";
import { createNodeImageProgram } from "@sigma/node-image";
import {
  $,
  api,
  avatar,
  enc,
  esc,
  faceURL,
  fmtDate,
  icon,
  load,
  nf,
  norm,
  personName,
  plural,
  store,
  thumbURL,
} from "./core.js";
import { goTo } from "./nav.js";
import { openPhoto, peopleTabs, photoOpen } from "./ui.js";

const PALETTE = [
  "#f0527d",
  "#2f7de1",
  "#f2a20c",
  "#16a06a",
  "#9254de",
  "#0fb5c4",
  "#e8622c",
  "#b8c400",
  "#7a5c48",
  "#d14bb8",
];

// Settings (persisted).
const opts = Object.assign({ mode: "relative", minShared: 2, hideLonely: true }, load(":map:opts", {}));
const saveOpts = () => store(":map:opts", opts);

const mapView = {
  data: null, // /api/people/graph
  sig: "", // data signature, to rebuild only when something changed
  byId: new Map(), // person id → node data
  pairs: new Map(), // person id → [{other, together, rel}] (all edges, unfiltered)
  graph: null,
  sigma: null,
  hovered: null,
  selected: null,
  pair: null, // other person whose shared photos are shown
  retryT: null,
  active: false,
};

// ---------- Skeleton ----------
$("map").innerHTML = `<header class="page-head wrap"><h1>People</h1>${peopleTabs("map")}<span class="grow"></span>
    <div class="field">${icon("search")}<input id="mSearch" type="search" placeholder="Find someone" aria-label="Find someone" list="mNames" autocomplete="off" spellcheck="false"><datalist id="mNames"></datalist></div>
    <div class="menu-wrap"><button class="quiet" data-pop="mOptions" aria-expanded="false">${icon("options")} Options</button>
      <div class="pop hidden" id="mOptions">
        <label>Close together means<select id="mMode"><option value="relative">Rarely apart</option><option value="absolute">Most photos together</option></select></label>
        <label>Draw a line from<select id="mMin">${[1, 2, 3, 5, 10, 20].map((n) => `<option value="${n}">${plural(n, "shared photo", "shared photos")}</option>`).join("")}</select></label>
        <label class="check"><input type="checkbox" id="mLonely"> Hide people without a line</label>
        <button data-close id="mRelayout">Arrange differently</button>
      </div></div></header>
  <div class="m-wrap"><div class="m-stage" id="mStage"></div><aside class="m-panel" id="mPanel"></aside>
    <div class="m-status hidden" id="mStatus" role="status"></div></div>`;

$("mMode").value = opts.mode;
$("mMin").value = String(opts.minShared);
$("mLonely").checked = opts.hideLonely;
$("mMode").addEventListener("change", () => {
  opts.mode = $("mMode").value;
  saveOpts();
  rebuild(true);
});
$("mMin").addEventListener("change", () => {
  opts.minShared = Number($("mMin").value);
  saveOpts();
  rebuild(true);
});
$("mLonely").addEventListener("change", () => {
  opts.hideLonely = $("mLonely").checked;
  saveOpts();
  rebuild(true);
});
$("mRelayout").addEventListener("click", () => rebuild(true, { shuffle: true }));

// ---------- Loading ----------
function status(msg) {
  $("mStatus").classList.toggle("hidden", !msg);
  $("mStatus").textContent = msg || "";
}

async function refresh() {
  clearTimeout(mapView.retryT);
  if (!mapView.active) return;
  let data;
  try {
    data = await api("/api/people/graph");
  } catch (err) {
    // 409 while the library syncs or faces are being grouped.
    status(/not ready/.test(err.message) ? "Sorting your faces …" : `Error: ${err.message}`);
    mapView.retryT = setTimeout(refresh, 2000);
    return;
  }
  status(data.nodes.length ? "" : "No one here yet. Name a few faces first.");
  const sig = JSON.stringify([
    data.nodes.map((n) => [n.id, n.name, n.avatarFaceID, n.photos]),
    data.edges.map((e) => [e.a, e.b, e.together]),
  ]);
  if (sig === mapView.sig) return;
  mapView.sig = sig;
  mapView.data = data;
  mapView.byId = new Map(data.nodes.map((n) => [n.id, n]));
  mapView.pairs = new Map(data.nodes.map((n) => [n.id, []]));
  for (const e of data.edges) {
    const a = mapView.byId.get(e.a),
      b = mapView.byId.get(e.b);
    const rel = e.together / Math.sqrt(a.photos * b.photos); // Ochiai: 1 = always together
    mapView.pairs.get(e.a).push({ other: e.b, together: e.together, rel });
    mapView.pairs.get(e.b).push({ other: e.a, together: e.together, rel });
  }
  for (const list of mapView.pairs.values()) list.sort((x, y) => y.together - x.together || y.rel - x.rel);
  $("mNames").innerHTML = data.nodes.map((n) => `<option value="${esc(personName(n))}">`).join("");
  if (mapView.selected && !mapView.byId.has(mapView.selected)) {
    mapView.selected = null;
    mapView.pair = null;
  }
  rebuild(false);
}

// ---------- Graph + layout ----------
// Stable pseudo-random start positions, so the same people give the same map.
function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function seeded(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function buildGraph(shuffle) {
  const { nodes, edges } = mapView.data;
  const g = new Graph({ type: "undirected" });
  const maxPhotos = Math.max(1, ...nodes.map((n) => n.photos));
  const maxTogether = Math.max(1, ...edges.map((e) => e.together));
  const salt = shuffle ? Math.floor(Math.random() * 1e9) : 0;
  for (const n of nodes) {
    const rnd = seeded(hash(n.id) + salt);
    g.addNode(n.id, {
      x: rnd() * 100,
      y: rnd() * 100,
      size: 7 + 17 * Math.sqrt(n.photos / maxPhotos),
      label: personName(n),
      image: n.avatarFaceID ? faceURL(n.avatarFaceID) : undefined,
      type: n.avatarFaceID ? "image" : "circle",
      photos: n.photos,
    });
  }
  for (const e of edges) {
    if (e.together < opts.minShared) continue;
    const rel = e.together / Math.sqrt(mapView.byId.get(e.a).photos * mapView.byId.get(e.b).photos);
    const weight = opts.mode === "relative" ? rel : e.together / maxTogether;
    g.addEdge(e.a, e.b, { weight, together: e.together, size: 0.4 + 3.6 * weight });
  }
  if (opts.hideLonely)
    g.forEachNode((n) => {
      if (g.degree(n) === 0 && n !== mapView.selected) g.dropNode(n);
    });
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
    settings: {
      ...forceAtlas2.inferSettings(g),
      edgeWeightInfluence: 1,
      gravity: 0.5,
      scalingRatio: 8,
      barnesHutOptimize: g.order > 300,
    },
  });
  // Push overlapping faces apart (sizes are in screen pixels, so use the graph's extent as scale).
  let minX = Infinity,
    maxX = -Infinity;
  g.forEachNode((_, a) => {
    minX = Math.min(minX, a.x);
    maxX = Math.max(maxX, a.x);
  });
  const scale = (maxX - minX || 1) / 900;
  noverlap.assign(g, {
    maxIterations: 200,
    inputReducer: (_, a) => ({ x: a.x, y: a.y, size: a.size * scale }),
    settings: { margin: 3 * scale, ratio: 1.1 },
  });
  return g;
}

// rebuild recomputes the graph from mapView.data; with animate, nodes glide from their old positions.
function rebuild(animate, { shuffle = false } = {}) {
  if (!mapView.data || !mapView.active) return;
  const g = buildGraph(shuffle);
  const old = mapView.graph;
  if (!mapView.sigma) {
    mapView.graph = g;
    createSigma();
    renderPanel();
    return;
  }
  if (animate && old) {
    const targets = {};
    g.forEachNode((n, a) => {
      targets[n] = { x: a.x, y: a.y };
      if (old.hasNode(n)) {
        const o = old.getNodeAttributes(n);
        g.mergeNodeAttributes(n, { x: o.x, y: o.y });
      }
    });
    mapView.graph = g;
    mapView.sigma.setGraph(g);
    animateNodes(g, targets, { duration: 700, easing: "quadraticInOut" });
  } else {
    mapView.graph = g;
    mapView.sigma.setGraph(g);
  }
  renderPanel();
}

// ---------- Rendering ----------
// Canvas and WebGL need plain colours; the tokens use light-dark(), which only an element's style resolves.
const probe = document.createElement("i");
probe.hidden = true;
document.body.appendChild(probe);
const colours = new Map();
const css = (name) => {
  if (!colours.has(name)) {
    probe.style.color = `var(${name})`;
    colours.set(name, getComputedStyle(probe).color);
  }
  return colours.get(name);
};

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
// Labels and hover boxes follow the page theme (the defaults are black on white).
function drawLabel(ctx, d, s) {
  if (!d.label) return;
  ctx.font = `${s.labelWeight} ${s.labelSize}px ${s.labelFont}`;
  const w = ctx.measureText(d.label).width;
  const x = d.x + d.size + 4,
    y = d.y + s.labelSize / 3;
  ctx.fillStyle = css("--map-label-bg");
  roundRect(ctx, x - 3, d.y - s.labelSize / 2 - 3, w + 6, s.labelSize + 6, 4);
  ctx.fill();
  ctx.fillStyle = css("--ink");
  ctx.fillText(d.label, x, y);
}
function drawHover(ctx, d, s) {
  ctx.fillStyle = css("--float");
  ctx.shadowBlur = 8;
  ctx.shadowColor = "rgba(0,0,0,.35)";
  ctx.beginPath();
  ctx.arc(d.x, d.y, d.size + 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.shadowBlur = 0;
  drawLabel(ctx, { ...d, label: d.photos ? `${d.label} · ${nf(d.photos)} photos` : d.label }, s);
}

// Nodes that are neither the focus nor one of its neighbours are drawn as small grey dots.
function focusSet() {
  const f = mapView.hovered || mapView.selected;
  if (!f || !mapView.graph.hasNode(f)) return null;
  const set = new Set(mapView.graph.neighbors(f));
  set.add(f);
  if (mapView.selected && mapView.graph.hasNode(mapView.selected)) set.add(mapView.selected);
  return set;
}

function createSigma() {
  const ImageProgram = createNodeImageProgram({
    padding: 0.14,
    size: { mode: "force", value: 128 },
    drawLabel,
    drawHover,
    keepWithinCircle: true,
  });
  mapView.sigma = new Sigma(mapView.graph, $("mStage"), {
    nodeProgramClasses: { image: ImageProgram },
    defaultDrawNodeLabel: drawLabel,
    defaultDrawNodeHover: drawHover,
    labelRenderedSizeThreshold: 9,
    labelDensity: 0.6,
    labelFont: getComputedStyle(document.body).fontFamily,
    labelSize: 14,
    labelWeight: "600",
    zIndex: true,
    stagePadding: 60,
    allowInvalidContainer: true, // the view may be hidden while a layout animation runs
    minCameraRatio: 0.05,
    maxCameraRatio: 4,
    nodeReducer: (n, d) => {
      const set = focusSet();
      const res = { ...d };
      if (n === mapView.selected) {
        res.highlighted = true;
        res.zIndex = 3;
        res.forceLabel = true;
      }
      if (set && !set.has(n)) {
        res.type = "circle";
        res.color = css("--map-dim");
        res.label = "";
        res.size = Math.max(3, d.size * 0.45);
        res.zIndex = 0;
        res.image = undefined;
      } else if (set) {
        res.zIndex = Math.max(res.zIndex || 0, 2);
        res.forceLabel = true;
      }
      return res;
    },
    edgeReducer: (e, d) => {
      const res = { ...d, color: css("--map-edge") };
      const f = mapView.hovered || mapView.selected;
      if (f && mapView.graph.hasNode(f)) {
        if (!mapView.graph.hasExtremity(e, f)) res.hidden = true;
        else {
          res.color = css("--map-edge-on");
          res.size = Math.max(1.2, d.size * 1.4);
          res.zIndex = 1;
        }
      }
      if (
        mapView.pair &&
        mapView.selected &&
        mapView.graph.hasEdge(mapView.selected, mapView.pair) &&
        mapView.graph.edge(mapView.selected, mapView.pair) === e
      ) {
        res.color = css("--red");
        res.size = Math.max(2.5, d.size * 1.8);
      }
      return res;
    },
  });
  mapView.sigma.on("enterNode", ({ node }) => {
    mapView.hovered = node;
    $("mStage").style.cursor = "pointer";
    mapView.sigma.refresh({ skipIndexation: true });
  });
  mapView.sigma.on("leaveNode", () => {
    mapView.hovered = null;
    $("mStage").style.cursor = "";
    mapView.sigma.refresh({ skipIndexation: true });
  });
  mapView.sigma.on("clickNode", ({ node }) => select(node === mapView.selected ? null : node));
  mapView.sigma.on("clickStage", () => select(null));
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    colours.clear();
    mapView.sigma?.refresh();
  });
}

function select(id, { focus = false } = {}) {
  mapView.selected = id;
  mapView.pair = null;
  if (id && !mapView.graph.hasNode(id) && opts.hideLonely) rebuild(false); // a lonely person was picked via search
  if (mapView.sigma) mapView.sigma.refresh({ skipIndexation: true });
  if (id && focus && mapView.sigma && mapView.graph.hasNode(id)) {
    const p = mapView.sigma.getNodeDisplayData(id);
    if (p)
      mapView.sigma
        .getCamera()
        .animate({ x: p.x, y: p.y, ratio: Math.min(mapView.sigma.getCamera().ratio, 0.5) }, { duration: 500 });
  }
  renderPanel();
}

// ---------- Side panel ----------
function companionRow(c, max) {
  const o = mapView.byId.get(c.other);
  return `<button class="m-comp" aria-pressed="${mapView.pair === c.other}" data-pair="${esc(c.other)}" title="Show shared photos">
    ${avatar(o)}<span>${esc(personName(o))}<i style="width:${Math.max(4, (100 * c.together) / max).toFixed(0)}%"></i></span><small>${nf(c.together)}</small></button>`;
}

function renderPanel() {
  const el = $("mPanel");
  if (!mapView.data) {
    el.innerHTML = "";
    return;
  }
  if (!mapView.selected) {
    const top = [...mapView.data.edges].sort((x, y) => y.together - x.together).slice(0, 12);
    el.innerHTML = `<h2>Most often together</h2>
      <p class="muted">People who share many photos are close to each other. Rings of the same colour mark circles of people. Click someone to see who they are with.</p>
      <div class="m-list">${
        top
          .map((e) => {
            const a = mapView.byId.get(e.a),
              b = mapView.byId.get(e.b);
            return `<button class="m-comp two" data-sel="${esc(e.a)}" data-pair="${esc(e.b)}">${avatar(a)}${avatar(b)}<span>${esc(personName(a))} & ${esc(personName(b))}</span><small>${nf(e.together)}</small></button>`;
          })
          .join("") || `<p class="muted">No shared photos yet.</p>`
      }</div>`;
    return;
  }
  const p = mapView.byId.get(mapView.selected);
  const comps = mapView.pairs.get(mapView.selected) || [];
  const max = Math.max(1, ...comps.map((c) => c.together));
  el.innerHTML = `<div class="m-person">${avatar(p)}<div><h2>${esc(personName(p))}</h2><p class="muted">${plural(p.photos, "photo", "photos")}</p></div>
      <button class="quiet" id="mClose" aria-label="Close">${icon("x")}</button></div>
    <button id="mOpenPerson">See all photos</button>
    <div id="mTogether"></div>
    <h3>Together with</h3>
    <div class="m-list">${comps.map((c) => companionRow(c, max)).join("") || `<p class="muted">Not on a photo with anyone else.</p>`}</div>`;
  if (mapView.pair) loadTogether();
}

async function loadTogether() {
  const a = mapView.selected,
    b = mapView.pair;
  const box = $("mTogether");
  box.innerHTML = `<h3>Together with ${esc(personName(mapView.byId.get(b)))}</h3><p class="muted">Loading …</p>`;
  try {
    const res = await api(`/api/people/together?a=${enc(a)}&b=${enc(b)}`);
    if (mapView.selected !== a || mapView.pair !== b) return;
    box.innerHTML = `<h3>With ${esc(personName(mapView.byId.get(b)))}, ${plural(res.files.length, "photo", "photos")}</h3>
      <div class="m-thumbs">${res.files.map((f) => `<button data-file="${f.id}" data-caption="${esc(fmtDate(f.creationTime))} · ${esc(f.title)}" aria-label="See photo from ${esc(fmtDate(f.creationTime))}"><img loading="lazy" src="${esc(thumbURL(f.id))}" alt=""></button>`).join("")}</div>`;
  } catch (err) {
    box.innerHTML = `<p class="err">${esc(err.message)}</p>`;
  }
}

$("mPanel").addEventListener("click", (e) => {
  const t = e.target;
  if (t.closest("#mClose")) {
    select(null);
    return;
  }
  if (t.closest("#mOpenPerson")) {
    goTo(`person-${mapView.selected}`);
    return;
  }
  const img = t.closest("[data-file]");
  if (img) {
    openPhoto(Number(img.dataset.file), img.dataset.caption);
    return;
  }
  const btn = t.closest("[data-pair]");
  if (!btn) return;
  if (btn.dataset.sel) select(btn.dataset.sel, { focus: true });
  mapView.pair = mapView.pair === btn.dataset.pair ? null : btn.dataset.pair;
  if (mapView.sigma) mapView.sigma.refresh({ skipIndexation: true });
  renderPanel();
  if (mapView.pair) $("mTogether").scrollIntoView({ block: "nearest" });
});

// ---------- Search + keys ----------
$("mSearch").addEventListener("change", () => {
  const q = norm($("mSearch").value);
  if (!q || !mapView.data) return;
  const hit =
    mapView.data.nodes.find((n) => norm(personName(n)) === q) ||
    mapView.data.nodes.find((n) => norm(personName(n)).includes(q));
  if (hit) {
    select(hit.id, { focus: true });
    $("mSearch").blur();
  }
});
document.addEventListener("keydown", (e) => {
  if (!mapView.active || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target === $("mSearch")) {
    if (e.key === "Escape") $("mSearch").blur();
    return;
  }
  if (e.key === "Escape") {
    if (photoOpen()) return;
    if (mapView.pair) {
      mapView.pair = null;
      mapView.sigma.refresh({ skipIndexation: true });
      renderPanel();
    } else {
      select(null);
      mapView.sigma?.getCamera().animatedReset();
    }
  } else if (e.key === "/") {
    e.preventDefault();
    $("mSearch").focus();
    $("mSearch").select();
  }
});

// ---------- View switching ----------
document.addEventListener("easy-ente:view", (e) => {
  const on = e.detail.view === "map";
  if (on === mapView.active) return;
  mapView.active = on;
  if (on) {
    status(mapView.data ? "" : "Loading people …");
    if (mapView.sigma) {
      mapView.sigma.resize();
      mapView.sigma.refresh();
    }
    refresh();
  } else clearTimeout(mapView.retryT);
});
