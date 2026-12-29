// Name faces: one group of photos at a time, "Who is this?". One click or key per answer,
// and the next face is there at once; saving happens in the background (library.js).
import {
  $,
  IS_MAC,
  api,
  avatar,
  esc,
  faceImg,
  faceURL,
  icon,
  isTextInput,
  load,
  nf,
  norm,
  personName,
  plural,
  store,
} from "./core.js";
import { goTo } from "./nav.js";
import { library, idle, isSaving, notSaved, patchPerson, people, refreshState, save, searchPeople } from "./library.js";
import { closePops, dialog, hidePeek, openDialog, personPicker, toast } from "./ui.js";

// ---------- Options (persisted) ----------
const DEF = { source: "open", sort: "confidence", minFaces: 2, minBlur: 10, minScore: 0.8 };
const opts = { ...DEF, ...load(":faces:opts", {}), source: DEF.source }; // always starts with unnamed faces
let namingSort = opts.sort; // the order to go back to after looking through ignored faces
const reviewing = () => opts.source === "ignored"; // second look at ignored faces
// The sharpness slider 0…1000 maps logarithmically onto 10…1000.
const blurFromSlider = (v) => Math.round(10 * Math.pow(100, Number(v) / 1000));
const sliderFromBlur = (b) => Math.round((1000 * Math.log(b / 10)) / Math.log(100));

const isIgnoredKey = (key) => key.startsWith("h:"); // groups that are looked through again

// ---------- State ----------
const PAGE = 40,
  STRIP = 14,
  FEW = 11,
  MANY = 240;
const view = {
  rows: [], // loaded groups: {key, data, off:Set (faces left out), skipped, all}
  i: 0, // the group on screen
  total: 0,
  more: true,
  loading: false,
  error: "",
  gen: 0,
  needLoad: true,
  active: false,
  shownAt: 0,
};
const cur = () => view.rows[view.i];
// not: people a leftover photo was just separated from; rev: changes with every answer, so that a late
// reply from the server never overwrites what was done in the meantime.
const newRow = (d) => ({
  key: d.key,
  data: d,
  off: new Set(),
  not: new Set(),
  left: false,
  rev: 0,
  skipped: false,
  all: false,
});
const setData = (r, d) => {
  r.key = d.key;
  r.data = r.not.size ? { ...d, suggestions: (d.suggestions || []).filter((s) => !r.not.has(s.personID)) } : d;
};
const chosen = (r) => r.data.faceIDs.filter((id) => !r.off.has(id));

// ---------- Loading ----------
function params(offset, limit, o = opts) {
  const q = {
    offset,
    limit,
    source: o.source,
    sort: o.sort,
    minFaces: o.minFaces,
    minBlur: Math.round(o.minBlur),
    minScore: Number(o.minScore).toFixed(2),
  };
  if (o.maxFaces) q.maxFaces = o.maxFaces;
  return new URLSearchParams(q);
}
const rowsURL = (...args) => `/api/faces/rows?${params(...args)}`;
// The first unnamed group, for the start page.
export const firstRowURL = () => rowsURL(0, 1, { ...opts, source: "open", sort: reviewing() ? namingSort : opts.sort });

// A row after a reload: new data, but what was already done on screen stays.
function updatedRow(d, old) {
  const row = newRow(d);
  if (old) {
    Object.assign(row, { skipped: old.skipped, not: old.not, left: old.left, all: old.all });
    row.off = new Set(d.faceIDs.filter((id) => old.off.has(id)));
  }
  setData(row, d);
  return row;
}
async function reload(preferKeys = []) {
  const gen = ++view.gen,
    at = view.i,
    currentKey = cur()?.key;
  const limit = Math.min(500, Math.max(PAGE, view.rows.length + preferKeys.length));
  view.needLoad = false;
  view.loading = true;
  view.error = "";
  if (!view.rows.length) render();
  try {
    await idle();
    const res = await api(rowsURL(0, limit));
    if (gen !== view.gen) return;
    const old = new Map(view.rows.map((r) => [r.key, r]));
    view.rows = (res.rows || []).map((d) => updatedRow(d, old.get(d.key)));
    // Photos left out of a group stay in the list, even if the options would hide such small groups.
    const have = new Set(view.rows.map((x) => x.key));
    for (const o of old.values()) {
      if (!o.left || have.has(o.key)) continue;
      const { row } = await api(`/api/faces/row?key=${encodeURIComponent(o.key)}`);
      if (gen !== view.gen) return;
      if (row) {
        setData(o, row);
        view.rows.push(o);
      }
    }
    view.total = res.total || 0;
    view.more = view.rows.length < view.total;
    const find = (keys) => view.rows.findIndex((r) => keys.includes(r.key));
    view.i =
      [find(preferKeys), currentKey ? find([currentKey]) : -1, Math.min(at, view.rows.length - 1)].find(
        (i) => i >= 0,
      ) ?? 0;
  } catch (err) {
    if (gen === view.gen) view.error = err.message;
  } finally {
    if (gen === view.gen) {
      view.loading = false;
      render();
    }
  }
}
async function loadMore() {
  if (view.loading || !view.more) return;
  const gen = view.gen;
  view.loading = true;
  try {
    await idle();
    if (gen !== view.gen) return;
    const res = await api(rowsURL(view.rows.length, PAGE));
    if (gen !== view.gen) return;
    const have = new Set(view.rows.map((r) => r.key));
    const fresh = (res.rows || []).filter((d) => !have.has(d.key));
    const wasEmpty = !cur();
    view.rows.push(...fresh.map(newRow));
    view.total = Math.max(res.total || 0, view.rows.length);
    // Changes shift the server's order, so a page may repeat known groups; a full reload sorts that out.
    if (!fresh.length) {
      view.more = false;
      if (view.rows.length < view.total) view.needLoad = true;
    } else view.more = view.rows.length < view.total;
    if (wasEmpty) render();
    else renderStrip();
  } catch (err) {
    if (gen === view.gen) {
      view.error = err.message;
      if (!cur()) render();
    }
  } finally {
    if (gen === view.gen) view.loading = false;
  }
}
// Once changes are saved, the waiting groups get fresh suggestions: a new person shows up as a
// suggestion, a bad photo disappears everywhere. The group on screen is left alone, so nothing
// moves under the cursor.
let freshT = null;
document.addEventListener("easy-ente:saved", () => {
  clearTimeout(freshT);
  freshT = setTimeout(async () => {
    if (isSaving() || !view.active || view.needLoad || !view.rows.length) return;
    refreshState();
    const gen = view.gen;
    try {
      const res = await api(rowsURL(0, Math.min(500, view.rows.length + 10)));
      if (gen !== view.gen || isSaving()) return;
      const byKey = new Map((res.rows || []).map((d) => [d.key, d]));
      for (const r of view.rows) if (r !== cur() && byKey.has(r.key) && !r.off.size) setData(r, byKey.get(r.key));
      view.total = res.total || 0;
      view.more = view.rows.length < view.total;
      renderHead();
      renderStrip();
      preload();
    } catch {
      /* the next change tries again */
    }
  }, 500);
});
// The next faces are fetched ahead, so moving on never waits for an image.
const kept = [];
function preload() {
  for (const r of view.rows.slice(view.i + 1, view.i + 6)) {
    for (const id of [
      ...r.data.faceIDs.slice(0, FEW),
      ...(r.data.suggestions || []).map((s) => s.bestFaceID).filter(Boolean),
    ]) {
      const url = faceURL(id);
      if (kept.some((im) => im.dataset.url === url)) continue;
      const im = new Image();
      im.dataset.url = url;
      im.src = url;
      kept.push(im);
    }
  }
  kept.splice(0, Math.max(0, kept.length - 200));
}

// ---------- Rendering ----------
$("faces").innerHTML = `<div class="who">
  <header class="who-head">
    <p id="wCount" aria-live="polite"></p>
    <div class="meter" id="wMeter" role="img"><i></i></div>
    <div class="menu-wrap">
      <button class="quiet" data-pop="wOptions" aria-expanded="false">${icon("options")} Options</button>
      <div class="pop hidden" id="wOptions">
        <label>Order<select id="oSort"><option value="size">Most photos first</option><option value="confidence">Easiest first</option></select></label>
        <label>Only people seen at least<select id="oMin">${[1, 2, 3, 5, 10].map((n) => `<option value="${n}">${n === 1 ? "once" : `${n} times`}</option>`).join("")}</select></label>
        <label>Hide blurry faces<input id="oBlur" type="range" min="0" max="1000" step="10"><small><span>show all</span><span>only sharp</span></small></label>
        <label>Hide things that may not be a face<input id="oScore" type="range" min="0.8" max="1" step="0.01"><small><span>show all</span><span>only sure ones</span></small></label>
        <hr>
        <button data-close id="oReview"></button>
        <button data-close id="oBulk">Ignore everyone seen only once …</button>
        <button data-close id="oRegroup">Sort faces into groups again</button>
        <button data-close id="oKeys">Keyboard shortcuts <kbd>?</kbd></button>
      </div>
    </div>
  </header>
  <div id="wStage"></div>
  <div class="strip" id="wStrip" aria-label="Up next"></div>
</div>`;
const stage = $("wStage");

const LIKELY = 0.6,
  MAYBE = 0.3;
function likely(probability) {
  if (probability >= 0.85) return "Very likely";
  if (probability >= LIKELY) return "Likely";
  return probability >= MAYBE ? "Maybe" : "Unlikely";
}
const OFTEN = 4; // groups
// A bad photo resembles everyone, so it gets suggested for group after group, next to other people.
// Counts the groups where that happens, to point the photo out.
function keepsComingUp(s) {
  if (!s.bestFaceID) return 0;
  const n = view.rows.filter((r) => {
    const sugs = r.data.suggestions || [],
      me = sugs.find((x) => x.bestFaceID === s.bestFaceID);
    return me && (me.probability < LIKELY || sugs.some((x) => x !== me && x.probability >= MAYBE));
  }).length;
  return n >= OFTEN ? n : 0;
}
function suggestionHTML(s, i) {
  const name = esc(s.name || "Unnamed");
  return `<li class="sug ${i === 0 && s.probability >= LIKELY ? "top" : ""}">
    <button class="sug-yes" data-assign="${i}" data-peek>
      ${faceImg(s.bestFaceID, "sug-face", { name: s.name, lazy: false })}
      <span class="sug-name"><kbd>${i + 1}</kbd><b>${name}</b></span>
      <span class="sug-how" title="${Math.round(s.probability * 100)} % match">${likely(s.probability)}</span>
    </button>
    <div class="sug-no">
      <button data-reject="${i}" title="Never suggest ${name} for this face again (Shift+${i + 1})">${icon("x")} Not ${name}</button>
      ${s.bestFaceID ? badPhotoHTML(s, i, name) : ""}
    </div></li>`;
}
function badPhotoHTML(s, i, name) {
  const often = keepsComingUp(s),
    key = `${IS_MAC ? "⌥" : "Alt+"}${i + 1}`;
  const title = `The photo of ${name} shown here is blurry or odd: ${name} keeps it, but it is no longer used to recognise faces (${key})`;
  return `<button data-bad="${i}" class="${often ? "often" : ""}" title="${title}">${icon("blur")} ${often ? `Bad photo? Seen in ${often} groups` : "Bad photo"}</button>`;
}

// Tips appear in the situation they are about, on real faces, for a few faces at most.
const TIPS = {
  bad: [
    "The same photo keeps being suggested? If it's blurry, click <b>Bad photo</b> below it and it won't come back.",
    4,
  ],
  name: ["These photos all show the same person. Click the right name, or press its number.", 3],
  undo: ["Wrong click? Press <kbd>Z</kbd>, as often as you like. Your answers are saved in Ente.", 2],
};
const seen = load(":tips", { bad: 0, name: 0, undo: 0, off: false });
const setSeen = (patch) => {
  Object.assign(seen, patch);
  store(":tips", seen);
};
let answered = 0,
  tipRow = null,
  tipNow = null;
function tipHTML(r, sugs) {
  if (tipRow !== r) {
    tipRow = r;
    const fits = { bad: sugs.some(keepsComingUp), name: !answered && sugs.length > 0, undo: answered > 0 };
    tipNow = seen.off ? null : Object.keys(TIPS).find((k) => fits[k] && seen[k] < TIPS[k][1]) || null;
    if (tipNow) setSeen({ [tipNow]: seen[tipNow] + 1 });
  }
  return tipNow
    ? `<div class="tip"><p>${TIPS[tipNow][0]}</p><button class="link" data-tips-off>Hide tips</button></div>`
    : "";
}

// Without a suggestion, offer the people who are on most photos: picking a face is easier than typing.
let picks = [];
function quickPicksHTML() {
  // The order stays the same while naming, so faces can be found again without searching.
  const now = new Map(people().map((p) => [p.id, p]));
  if (!picks.length) picks = [...now.keys()].slice(0, 12);
  const top = picks.map((id) => now.get(id)).filter(Boolean);
  return `<p class="muted">Doesn't look like anyone you've named yet.${top.length ? " Is it one of them after all?" : ""}</p>
    ${top.length ? `<div class="quick">${top.map((p) => `<button data-pick="${esc(p.id)}">${avatar(p)}<span>${esc(personName(p))}</span></button>`).join("")}</div>` : ""}`;
}

function photosHTML(r) {
  const ids = r.data.faceIDs,
    limit = r.all ? MANY : FEW,
    rest = ids.length - limit;
  const cover = `<div class="cover" data-peek>${faceImg(r.data.coverFaceID || ids[0], "", { lazy: false })}</div>`;
  if (ids.length < 2) return cover;
  const photo = (id, i) => {
    const off = r.off.has(id);
    return `<button data-off="${i}" data-peek aria-pressed="${!off}" aria-label="Photo ${i + 1}, ${off ? "left out" : "included"}">${faceImg(id, "", { lazy: r.all })}</button>`;
  };
  return `${cover}<div class="same ${r.all ? "all" : ""}">${ids.slice(0, limit).map(photo).join("")}
      ${rest > 0 && !r.all ? `<button class="more" data-all>+${nf(rest)}</button>` : ""}</div>
    ${r.all && ids.length > FEW ? `<button data-few>Show fewer</button>` : ""}
    <p class="hint">${hintHTML(r)}${rest > 0 && r.all ? ` Showing the first ${nf(MANY)}.` : ""}</p>`;
}
function hintHTML(r) {
  if (!r.off.size) return "Someone else in there? Click that photo to leave it out.";
  const next = r.off.size === r.data.faceIDs.length ? "Keep at least one." : "You'll be asked about that later.";
  return `<b>${plural(r.off.size, "photo", "photos")} left out.</b> ${next} <button class="link" data-all-on>Include all</button>`;
}

function renderHead() {
  const s = library.state?.stats;
  $("wCount").innerHTML = reviewing()
    ? `<b>${plural(view.total, "ignored group", "ignored groups")}</b> to look through again`
    : `<b>${plural(view.total, "group", "groups")} of faces</b> to go`;
  const done = s?.faces ? ((s.assigned + s.ignored) / s.faces) * 100 : 0;
  $("wMeter").firstElementChild.style.width = `${done}%`;
  $("wMeter").setAttribute("aria-label", `${Math.floor(done)} % of all faces are sorted`);
  $("wMeter").title = `${Math.floor(done)} % of all faces are sorted`;
}
function message(title, text, buttons = "") {
  stage.innerHTML = `<div class="empty"><h1>${title}</h1><p>${text}</p><div class="row">${buttons}</div></div>`;
  $("wStrip").innerHTML = "";
}
function renderNoGroup() {
  if (view.error)
    return message("That didn't load", esc(view.error), `<button class="primary" data-retry>Try again</button>`);
  if (view.loading || view.more) return message("Loading …", "");
  const skipped = view.rows.filter((x) => x.skipped).length;
  const toPeople = (cls = "") => `<button class="${cls}" data-go="people">See your people</button>`;
  if (skipped)
    return message(
      "You're through",
      `You skipped ${plural(skipped, "group", "groups")}.`,
      `<button class="primary" data-again>Look at them again</button>${toPeople()}`,
    );
  if (reviewing())
    return message(
      "Nothing ignored here",
      "There are no ignored faces to look through.",
      `<button class="primary" data-open-source>Back to naming</button>`,
    );
  const hidden = opts.minFaces > 1;
  message(
    "Everyone has a name",
    hidden
      ? `People seen fewer than ${opts.minFaces} times are hidden.`
      : "New faces show up here when you add photos.",
    `${toPeople("primary")}${hidden ? `<button data-rare>Show people seen only once</button>` : ""}`,
  );
}
function render() {
  if (!view.active) return;
  hidePeek();
  renderHead();
  if (!library.state?.ready)
    return message(
      "Sorting your faces …",
      library.error
        ? `Couldn't reach the app: ${esc(library.error)}`
        : "Photos of the same person are being put together. This only takes a moment.",
    );
  const r = cur();
  if (!r) return renderNoGroup();
  const sugs = (r.data.suggestions || []).slice(0, 5);
  stage.innerHTML = `<div class="who-main ${r.all ? "wide" : ""}">
    <div class="photos">${photosHTML(r)}</div>
    <div class="answer">
      <h1>Who is this?</h1>
      ${sugs.length ? `<ol class="sugs">${sugs.map(suggestionHTML).join("")}</ol>` : quickPicksHTML()}
      <div class="other">
        <div class="field"><input id="wName" type="text" autocomplete="off" spellcheck="false" aria-label="Type a name" placeholder="${sugs.length ? "Someone else? Type a name" : "Type a name"}"><kbd>N</kbd></div>
        <button data-ignore title="${reviewing() ? "Keep ignoring and go on" : "A stranger: this face won't be suggested again"}">${reviewing() ? "Keep ignored" : "I don't know them"} <kbd>I</kbd></button>
        <button class="quiet" data-skip>Skip <kbd>Space</kbd></button>
      </div>
      ${tipHTML(r, sugs)}
    </div></div>`;
  personPicker($("wName"), {
    source: (v) => {
      const name = v.trim();
      if (!name) return [];
      const hits = searchPeople(name, { limit: 5 }).map((person) => ({ person }));
      return hits.some((x) => norm(x.person.name) === norm(name)) ? hits : [...hits, { create: name }];
    },
    onPick: (it) =>
      it.create
        ? answer("new", { name: it.create })
        : answer("assign", { personID: it.person.id, name: it.person.name }),
  });
  view.shownAt = performance.now();
  renderStrip();
  preload();
  if (view.rows.length - view.i < 12) loadMore();
}
function renderStrip() {
  if (!cur()) {
    $("wStrip").innerHTML = "";
    return;
  }
  const from = Math.max(0, view.i - 2);
  $("wStrip").innerHTML = view.rows
    .slice(from, from + STRIP)
    .map((r, k) => {
      const i = from + k,
        label = `Group ${i + 1}, ${plural(r.data.faceCount, "photo", "photos")}`;
      return `<button data-jump="${i}" class="${r.skipped ? "skipped" : ""}" ${i === view.i ? 'aria-current="true"' : ""} aria-label="${label}">${faceImg(r.data.coverFaceID || r.data.faceIDs[0])}</button>`;
    })
    .join("");
}
const jump = (i) => {
  view.i = Math.max(0, Math.min(view.rows.length, i));
  render();
};

// ---------- Answers ----------
const REQUEST = {
  assign: ["/api/faces/assign", (faceIDs, x) => ({ faceIDs, personID: x.personID })],
  new: ["/api/faces/new-person", (faceIDs, x) => ({ faceIDs, name: x.name })],
  ignore: ["/api/faces/ignore", (faceIDs) => ({ faceIDs })],
};
function answer(kind, x = {}) {
  const r = cur();
  if (!r) return;
  if (kind === "ignore" && reviewing()) return skip();
  const faceIDs = chosen(r);
  if (!faceIDs.length) {
    toast("Keep at least one photo.");
    return;
  }
  const [path, body] = REQUEST[kind],
    req = body(faceIDs, x);
  if (isIgnoredKey(r.key)) req.rowKey = r.key;
  const { left, putBack } = takeOff(r, x.personID);
  answered++;
  render();
  toast(
    kind === "ignore"
      ? "You won't be asked about them again"
      : `${plural(faceIDs.length, "photo", "photos")} added to ${x.name || "Unnamed"}`,
    { undo: true },
  );
  save(path, req, { restore: putBack })
    .then((res) => {
      if (kind === "new" && res.personID)
        patchPerson(res.personID, { name: x.name, faceCount: faceIDs.length, avatarFaceID: faceIDs[0] });
      if (left && res.row && !left.rev && !left.off.size && cur() !== left) setData(left, res.row);
    })
    .catch((err) => {
      putBack();
      notSaved(err, "The photos are back on screen.");
      if (err.data?.undoID) reload(); // partly saved: only the server knows what is left
    });
}
// Takes an answered group off the list. Photos that were left out become a group of their own at the
// end, which won't suggest the person they were just separated from. putBack() reverts all of it.
function takeOff(r, personID) {
  const at = view.i,
    next = view.rows[at + 1],
    total = view.total;
  const left = r.off.size ? leftOver(r, personID) : null;
  view.rows.splice(at, 1);
  if (left) view.rows.push(left);
  else view.total = Math.max(0, view.total - 1);
  r.rev++;
  const putBack = () => {
    if (left && view.rows.includes(left)) view.rows.splice(view.rows.indexOf(left), 1);
    if (view.rows.some((other) => other.key === r.key)) return; // a reload was faster
    const i = next ? view.rows.indexOf(next) : -1;
    view.i = i >= 0 ? i : Math.min(at, view.rows.length);
    view.rows.splice(view.i, 0, r);
    view.total = Math.max(total, view.rows.length);
    r.rev++;
    r.skipped = false;
    render();
  };
  return { left, putBack };
}
function leftOver(r, personID) {
  const ids = r.data.faceIDs.filter((id) => r.off.has(id)),
    left = newRow(r.data);
  left.left = true;
  left.not = new Set(r.not);
  if (personID) left.not.add(personID);
  setData(left, { ...r.data, faceIDs: ids, faceCount: ids.length, coverFaceID: ids[0] });
  return left;
}

// "Not Anna" and "Bad photo" keep the group on screen and drop the suggestion at once, so the right
// name can be clicked without waiting.
function rejectSuggestion(i) {
  const r = cur(),
    s = r?.data.suggestions?.[i];
  if (!s) return;
  const req = { faceIDs: r.data.faceIDs, personID: s.personID };
  if (isIgnoredKey(r.key)) req.rowKey = r.key;
  dropSuggestions(
    r,
    [r],
    (x) => x.personID === s.personID,
    "/api/faces/reject",
    req,
    `${s.name} won't be suggested for this face again`,
  );
}
function markBadPhoto(i) {
  const r = cur(),
    s = r?.data.suggestions?.[i];
  if (!s?.bestFaceID) return;
  setSeen({ bad: TIPS.bad[1] });
  tipNow = null; // found it, no more tips about it
  dropSuggestions(
    r,
    view.rows,
    (x) => x.bestFaceID === s.bestFaceID,
    "/api/people/exclude-faces",
    { personID: s.personID, faceIDs: [s.bestFaceID], rowKey: r.key },
    `That photo of ${s.name} won't be used to recognise faces any more`,
  );
}
// Drops the matching suggestions of the given rows, then saves. What the server suggests instead is added
// behind the others: cards that are already there never move under the cursor.
function dropSuggestions(r, rows, hit, path, req, message) {
  const before = new Map();
  for (const row of rows) {
    const sugs = row.data.suggestions || [];
    if (!sugs.some(hit)) continue;
    before.set(row, sugs);
    row.data = { ...row.data, suggestions: sugs.filter((x) => !hit(x)) };
  }
  const rev = ++r.rev;
  const putBack = () => {
    r.rev++;
    for (const [row, sugs] of before) row.data = { ...row.data, suggestions: sugs };
    if (view.rows.includes(r)) view.i = view.rows.indexOf(r);
    render();
  };
  render();
  toast(message, { undo: true });
  save(path, req, { restore: putBack })
    .then((res) => {
      if (r.rev === rev && view.rows.includes(r) && !r.off.size && res.row?.key === r.key) addSuggestions(r, res.row);
    })
    .catch((err) => {
      putBack();
      notSaved(err);
    });
}
function addSuggestions(r, data) {
  const shown = r.data.suggestions || [],
    have = new Set(shown.map((x) => x.personID));
  const more = (data.suggestions || []).filter((x) => !r.not.has(x.personID) && !have.has(x.personID));
  r.data = { ...data, suggestions: [...shown, ...more] };
  if (more.length && cur() === r && document.activeElement !== $("wName")) render();
}
function skip() {
  const r = cur();
  if (!r) return;
  r.skipped = true;
  jump(view.i + 1);
}
function toggleOff(i) {
  const r = cur(),
    id = r.data.faceIDs[i];
  if (r.off.has(id)) r.off.delete(id);
  else r.off.add(id);
  stage.querySelector(".photos").innerHTML = photosHTML(r);
  stage.querySelector(`[data-off="${i}"]`)?.focus({ preventScroll: true });
}

const DOUBLE_CLICK = 180; // ms
stage.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  // A double click must not answer the next face as well.
  const answers = "assign" in d || "pick" in d || "ignore" in d || "skip" in d || "reject" in d || "bad" in d;
  if (answers && (e.detail > 1 || performance.now() - view.shownAt < DOUBLE_CLICK)) return;
  if ("assign" in d) {
    const s = cur().data.suggestions[d.assign];
    answer("assign", { personID: s.personID, name: s.name });
  } else if ("pick" in d) {
    const p = people().find((x) => x.id === d.pick);
    if (p) answer("assign", { personID: p.id, name: p.name });
  } else if ("reject" in d) rejectSuggestion(Number(d.reject));
  else if ("bad" in d) markBadPhoto(Number(d.bad));
  else if ("ignore" in d) answer("ignore");
  else if ("skip" in d) skip();
  else if ("off" in d) toggleOff(Number(d.off));
  else if ("all" in d) {
    cur().all = true;
    render();
  } else if ("few" in d) {
    cur().all = false;
    render();
  } else if ("allOn" in d) {
    cur().off.clear();
    render();
  } else if ("tipsOff" in d) {
    setSeen({ off: true });
    tipNow = null;
    render();
  } else if ("again" in d) {
    for (const r of view.rows) r.skipped = false;
    jump(0);
  } else if ("retry" in d) reload();
  else if ("rare" in d) {
    $("oMin").value = "1";
    applyOptions();
  } else if ("openSource" in d) setSource("open");
  else if ("go" in d) goTo(d.go);
});
$("wStrip").addEventListener("click", (e) => {
  const b = e.target.closest("[data-jump]");
  if (b) jump(Number(b.dataset.jump));
});

// ---------- Options ----------
function syncOptions() {
  $("oSort").value = opts.sort;
  $("oMin").value = String(opts.minFaces);
  $("oBlur").value = String(sliderFromBlur(opts.minBlur));
  $("oScore").value = String(opts.minScore);
  $("oReview").textContent = reviewing() ? "Back to unnamed faces" : "Look through ignored faces again";
  $("oBulk").disabled = reviewing();
}
function applyOptions() {
  Object.assign(opts, {
    sort: $("oSort").value,
    minFaces: Number($("oMin").value),
    minBlur: blurFromSlider($("oBlur").value),
    minScore: Number($("oScore").value),
  });
  store(":faces:opts", { ...opts, source: undefined, sort: reviewing() ? namingSort : opts.sort });
  syncOptions();
  view.rows = [];
  view.i = 0;
  view.more = true;
  reload();
}
function setSource(source) {
  if (source === opts.source) return;
  if (source === "ignored") namingSort = opts.sort;
  opts.source = source;
  $("oSort").value = source === "ignored" ? "confidence" : namingSort; // a second look starts with the likeliest matches
  applyOptions();
}
for (const id of ["oSort", "oMin", "oBlur", "oScore"]) $(id).addEventListener("change", applyOptions);
$("oReview").addEventListener("click", () => setSource(reviewing() ? "open" : "ignored"));
$("oRegroup").addEventListener("click", async () => {
  try {
    await idle();
    await api("/api/faces/recluster", {});
    library.state = { ...library.state, ready: false };
    view.rows = [];
    view.needLoad = true;
    render();
    setTimeout(refreshState, 800);
  } catch (err) {
    toast(err.message, { error: true });
  }
});
$("oBulk").addEventListener("click", ignoreSingles);
$("oKeys").addEventListener("click", showKeys);
syncOptions();

async function ignoreSingles() {
  // maxFaces counts all faces of a group, so hidden (blurry) faces are never ignored along with it.
  const o = { ...opts, source: "open", minFaces: 1, maxFaces: 1 },
    keys = [];
  const m = dialog({
    title: "Ignore everyone seen only once?",
    body: "<p>Counting …</p>",
    okText: "Ignore",
    okDisabled: true,
  });
  try {
    await idle();
    for (let offset = 0, total = 1; offset < total;) {
      const res = await api(rowsURL(offset, 500, o));
      if (m.closed) return;
      const rows = res.rows || [];
      if (!rows.length) break;
      keys.push(...rows.filter((r) => r.faceCount === 1).map((r) => r.key));
      offset += rows.length;
      total = res.total;
    }
  } catch (err) {
    m.setError(err.message);
    m.hideOk();
    return;
  }
  if (!keys.length) {
    m.setBody("<p>There is no one who appears only once.</p>");
    m.hideOk();
    return;
  }
  m.setBody(
    `<p><b>${plural(keys.length, "face", "faces")}</b> that appear only once, often passers-by, won't be suggested any more. Your photos stay as they are.</p><p class="muted">You can undo this, or look through ignored faces again later.</p>`,
  );
  m.onOk = async () => {
    await save("/api/faces/ignore-rows", { keys });
    toast(`${plural(keys.length, "face", "faces")} ignored`, { undo: true });
    reload();
  };
  m.setOk(true, `Ignore ${nf(keys.length)}`);
}
function showKeys() {
  const alt = IS_MAC ? "⌥" : "Alt";
  const rows = [
    ["1 – 5", "That's them"],
    ["Shift 1 – 5", "Not this person"],
    [`${alt} 1 – 5`, "Bad photo, stop using it"],
    ["N", "Type a name"],
    ["I", "I don't know them"],
    ["Space", "Skip"],
    ["E", "Show all photos"],
    ["← →", "Previous, next"],
    ["Z", "Undo"],
  ];
  dialog({
    title: "Keyboard shortcuts",
    okText: "Close",
    body: `<dl class="keys">${rows.map(([k, t]) => `<dt><kbd>${k}</kbd></dt><dd>${t}</dd>`).join("")}</dl>`,
    onOk: async () => {},
  })
    .el.querySelector("[data-no]")
    .remove();
}

// ---------- Keyboard ----------
document.addEventListener("keydown", (e) => {
  if (
    !view.active ||
    openDialog ||
    e.metaKey ||
    e.ctrlKey ||
    isTextInput(e.target) ||
    e.target.matches?.("select, input[type=range]")
  )
    return;
  const k = e.key.toLowerCase(),
    digit = /^(?:Digit|Numpad)([1-5])$/.exec(e.code || "");
  const run = (fn) => {
    e.preventDefault();
    if (!e.repeat) {
      closePops();
      fn();
    }
  };
  if (digit)
    return run(() => {
      const i = Number(digit[1]) - 1,
        s = cur()?.data.suggestions?.[i];
      if (!s) return;
      if (e.altKey) markBadPhoto(i);
      else if (e.shiftKey) rejectSuggestion(i);
      else answer("assign", { personID: s.personID, name: s.name });
    });
  if (e.altKey) return;
  if (k === "?") return run(showKeys);
  if (k === "arrowright" || k === "j") {
    e.preventDefault();
    if (view.i < view.rows.length - 1) jump(view.i + 1);
    return;
  }
  if (k === "arrowleft" || k === "k") {
    e.preventDefault();
    if (view.i > 0) jump(view.i - 1);
    return;
  }
  if (!cur()) return;
  if (k === " ") {
    if (e.target.matches?.("button:focus-visible")) return;
    return run(skip);
  }
  if (k === "n" || k === "/") return run(() => $("wName").focus());
  if (k === "i") return run(() => answer("ignore"));
  if (k === "escape" && cur().all)
    return run(() => {
      cur().all = false;
      render();
    });
  if (k === "e")
    return run(() => {
      cur().all = !cur().all;
      render();
    });
});

// ---------- View ----------
document.addEventListener("easy-ente:view", (e) => {
  const on = e.detail.view === "faces";
  if (on === view.active) return;
  view.active = on;
  hidePeek();
  if (!on) return;
  if (view.i >= view.rows.length && view.rows.length) {
    for (const r of view.rows) r.skipped = false;
    view.i = 0;
  }
  if (view.needLoad && library.state?.ready) reload();
  else render();
});
let wasReady = false;
document.addEventListener("easy-ente:state", () => {
  const ready = !!library.state?.ready;
  if (!ready) view.needLoad = true;
  if (view.active) {
    if (ready && view.needLoad && !view.loading) reload();
    else if (!ready || !wasReady) render();
    else renderHead();
  }
  wasReady = ready;
});
document.addEventListener("easy-ente:undone", (e) => {
  if (e.detail.restored) return;
  if (view.active) reload(e.detail.keys);
  else view.needLoad = true;
});
// Changes made elsewhere (person pages) alter the suggestions here.
export const facesChanged = () => {
  view.needLoad = true;
};
