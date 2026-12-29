// People: everyone you've named, and a page per person to fix wrong faces.
import { $, api, avatar, enc, esc, faceImg, icon, isTextInput, nf, norm, personName, plural } from "./core.js";
import { appScreen, goTo } from "./nav.js";
import {
  library,
  idle,
  ignoredPeople,
  notSaved,
  patchPerson,
  people,
  personById,
  refreshState,
  save,
  searchPeople,
} from "./library.js";
import { dialog, hidePeek, openDialog, peopleTabs, personPicker, toast } from "./ui.js";
import { facesChanged } from "./faces.js";

const LOOK = 0.4; // distance to the person's average from which a face is worth a look
const PAGE = 300,
  LIST_PAGE = 240;
const view = {
  active: false,
  id: null,
  person: null,
  faces: [],
  shown: PAGE,
  sort: "outlier",
  sel: new Set(),
  last: null,
  gen: 0,
  listShown: LIST_PAGE,
  ignored: false,
  sig: "",
};

$("people").innerHTML = `<div class="wrap" id="pList">
    <header class="page-head"><h1>People</h1>${peopleTabs("people")}<span class="grow"></span>
      <div class="field">${icon("search")}<input id="pSearch" type="search" placeholder="Find someone" aria-label="Find someone" autocomplete="off" spellcheck="false"></div></header>
    <div id="pGrid"></div></div>
  <div class="wrap hidden" id="pDetail"></div>`;

// ---------- Everyone ----------
const card = (p) =>
  `<a class="person" href="#person-${enc(p.id)}">${avatar(p)}<b>${esc(personName(p))}</b><small>${plural(p.faceCount || 0, "photo", "photos")}</small></a>`;
function renderList(force = true) {
  const q = norm($("pSearch").value),
    match = (p) => !q || norm(p.name).includes(q);
  const vis = people().filter(match),
    ign = ignoredPeople().filter(match);
  const sig = JSON.stringify([
    q,
    view.ignored,
    view.listShown,
    library.state?.ready,
    vis.map((p) => [p.id, p.name, p.faceCount, p.avatarFaceID]),
    ign.length,
  ]);
  if (!force && sig === view.sig) return;
  view.sig = sig;
  if (!library.state?.ready) {
    $("pGrid").innerHTML = `<div class="empty"><h1>Sorting your faces …</h1><p>${esc(library.error)}</p></div>`;
    return;
  }
  const more = vis.length - view.listShown;
  $("pGrid").innerHTML =
    `${vis.length ? `<div class="people">${vis.slice(0, view.listShown).map(card).join("")}</div>` : noOneHTML()}
    ${more > 0 ? `<p class="center"><button data-more>Show ${nf(more)} more</button></p>` : ""}${ign.length ? ignoredHTML(ign) : ""}`;
}
function noOneHTML() {
  const typed = $("pSearch").value.trim();
  if (typed) return `<div class="empty"><h1>No one called “${esc(typed)}”</h1></div>`;
  const start = library.state.stats?.rows ? `<a class="button primary" href="#faces">Name faces</a>` : "";
  return `<div class="empty"><h1>No one here yet</h1><p>Name a few faces and they show up here.</p>${start}</div>`;
}
function ignoredHTML(ign) {
  return `<section class="ignored">
    <button class="link" data-ignored aria-expanded="${view.ignored}">${view.ignored ? "Hide" : "Show"} ${plural(ign.length, "ignored group", "ignored groups")}</button>
    ${view.ignored ? `<div class="people small">${ign.slice(0, LIST_PAGE).map(card).join("")}</div>` : ""}</section>`;
}
$("pSearch").addEventListener("input", () => {
  view.listShown = LIST_PAGE;
  renderList();
});
$("pSearch").addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.target.value = "";
    renderList();
    e.target.blur();
  }
  if (e.key === "Enter") $("pGrid").querySelector(".person")?.click();
});
$("pGrid").addEventListener("click", (e) => {
  if (e.target.closest("[data-more]")) {
    view.listShown += 2 * LIST_PAGE;
    renderList();
  }
  if (e.target.closest("[data-ignored]")) {
    view.ignored = !view.ignored;
    renderList();
  }
});

// ---------- One person ----------
const person = () => personById(view.id) || view.person || { id: view.id, name: "", faceCount: 0 };
async function openPerson(id) {
  Object.assign(view, { id, person: null, faces: [], shown: PAGE, last: null });
  view.sel.clear();
  renderDetail("Loading photos …");
  await loadFaces();
}
async function loadFaces() {
  const gen = ++view.gen,
    id = view.id;
  try {
    await idle();
    const res = await api(`/api/people/${enc(id)}/faces?sort=${view.sort}`);
    if (gen !== view.gen) return;
    view.person = res.person || view.person;
    view.faces = res.faces || [];
    view.sel = new Set([...view.sel].filter((f) => view.faces.some((x) => x.faceID === f)));
    renderDetail();
  } catch (err) {
    if (gen === view.gen) renderDetail(`Couldn't load the photos: ${err.message}`);
  }
}
const faceTile = (f, i) =>
  `<button class="face" data-i="${i}" data-peek aria-pressed="${view.sel.has(f.faceID)}" aria-label="Photo ${i + 1}">${faceImg(f.faceID)}<i>${icon("check")}</i></button>`;
function renderDetail(note = "") {
  const p = person(),
    nm = esc(personName(p));
  const odd = view.sort === "outlier" ? view.faces.findIndex((f) => !(f.distance > LOOK)) : 0;
  const split = odd < 0 ? view.faces.length : odd; // outlier order: the doubtful faces are the first ones
  $("pDetail").innerHTML = `
    <a class="back" href="#people">${icon("back")} People</a>
    <header class="pd-head">${avatar(p)}
      <div><h1>${nm}</h1><p class="muted">${plural(p.faceCount || view.faces.length, "photo", "photos")}${p.hidden ? " · ignored" : ""}</p></div>
      <span class="grow"></span>
      ${p.hidden ? `<button class="primary" data-act="unhide">Stop ignoring</button>` : ""}
      <button data-act="rename">${icon("pencil")} ${p.name ? "Rename" : "Add a name"}</button>
      <button data-act="merge">Same as someone else …</button>
    </header>
    ${note ? `<p class="muted">${esc(note)}</p>` : facesHTML(split)}
    <div class="selbar" id="pdBar"></div>`;
  if ($("pdSort")) {
    $("pdSort").value = view.sort;
    $("pdSort").addEventListener("change", (e) => {
      view.sort = e.target.value;
      view.last = null;
      loadFaces();
    });
  }
  renderBar();
}
function facesHTML(split) {
  const nm = esc(personName(person())),
    rest = view.faces.slice(split, view.shown);
  return `${split ? `<section class="odd"><h2>Is this really ${nm}?</h2><p>${split === 1 ? "This one looks" : "These look"} different from the other photos. Click the wrong ones.</p><div class="faces big">${view.faces.slice(0, split).map(faceTile).join("")}</div></section>` : ""}
    <div class="pd-sub"><p class="muted">Click photos to select them.</p><span class="grow"></span>
      <select id="pdSort" aria-label="Order"><option value="outlier">Least similar first</option><option value="recent">Newest first</option></select></div>
    <div class="faces" id="pdGrid">${rest.map((f, k) => faceTile(f, split + k)).join("")}</div>
    ${view.faces.length > view.shown ? `<p class="center"><button data-act="more">Show ${nf(view.faces.length - view.shown)} more</button></p>` : ""}`;
}
function renderBar() {
  const n = view.sel.size,
    nm = esc(personName(person())),
    bar = $("pdBar");
  bar.classList.toggle("on", n > 0);
  bar.innerHTML = n
    ? `<b>${plural(n, "photo", "photos")} selected</b><span class="grow"></span>
    <button class="primary" data-act="remove">Not ${nm}</button>
    <button data-act="exclude" title="Right person, but blurry or odd: ${nm} keeps the photo, but it is no longer used to recognise faces">${icon("blur")} Bad photo</button>
    ${n === 1 ? `<button data-act="avatar">Use as profile picture</button>` : ""}
    <button class="quiet" data-act="clear" aria-label="Clear selection">${icon("x")}</button>`
    : "";
}
function select(i, range) {
  const on = range || !view.sel.has(view.faces[i].faceID);
  const [a, z] = range && view.last !== null ? [Math.min(view.last, i), Math.max(view.last, i)] : [i, i];
  for (let k = a; k <= z; k++) {
    const id = view.faces[k].faceID;
    if (on) view.sel.add(id);
    else view.sel.delete(id);
    $("pDetail").querySelector(`.face[data-i="${k}"]`)?.setAttribute("aria-pressed", String(on));
  }
  view.last = i;
  renderBar();
}

async function run(path, body, message, after = () => {}) {
  toast(message, { undo: true });
  facesChanged();
  after(); // shown at once, saved in the background
  try {
    await save(path, body);
    refreshState();
  } catch (err) {
    notSaved(err);
    await refreshState();
    if (view.id) loadFaces();
  }
}
const ACTIONS = {
  remove: () => dropFaces("/api/people/remove-faces", (n, nm) => `${n} removed from ${nm}`),
  exclude: () => dropFaces("/api/people/exclude-faces", (n, nm) => `${n} no longer used to recognise ${nm}`),
  avatar() {
    const p = person(),
      [faceID] = view.sel;
    view.sel.clear();
    run("/api/people/avatar", { personID: p.id, faceID }, `New profile picture for ${personName(p)}`, () => {
      patchPerson(p.id, { avatarFaceID: faceID });
      renderDetail();
    });
  },
  clear() {
    view.sel.clear();
    for (const b of $("pDetail").querySelectorAll('.face[aria-pressed="true"]'))
      b.setAttribute("aria-pressed", "false");
    renderBar();
  },
  more() {
    view.shown += PAGE;
    renderDetail();
  },
  unhide() {
    const p = person();
    run("/api/people/unhide", { personID: p.id }, `${personName(p)} is no longer ignored`, () => {
      patchPerson(p.id, { hidden: false });
      renderDetail();
    });
  },
  rename() {
    const p = person();
    let warned = "";
    dialog({
      title: p.name ? `Rename ${p.name}` : "Who is this?",
      okText: "Save",
      body: `<input id="dlgName" type="text" aria-label="Name" autocomplete="off" spellcheck="false" value="${esc(p.name)}">`,
      onOk: async (d) => {
        const name = d.body.querySelector("input").value.trim();
        if (!name) throw new Error("Please type a name.");
        if (name === p.name) return;
        if (warned !== name && people().some((x) => x.id !== p.id && norm(x.name) === norm(name))) {
          warned = name;
          d.setOk(true, "Save anyway");
          throw new Error(
            `You already have someone called ${name}. If it is the same person, use “Same as someone else” to combine them.`,
          );
        }
        run("/api/people/rename", { personID: p.id, name }, `Renamed to ${name}`, () => {
          patchPerson(p.id, { name });
          if (view.person) view.person.name = name;
          renderDetail();
        });
      },
    });
    const input = $("dlgName");
    input.select();
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        openDialog.ok();
      }
    });
  },
  merge() {
    const from = person();
    let into = null;
    const d = dialog({
      title: `Who is ${personName(from)} the same as?`,
      okText: "Combine",
      okDisabled: true,
      body: `<div class="field"><input type="text" placeholder="Type a name" aria-label="Type a name" autocomplete="off" spellcheck="false"></div><p class="muted" id="dlgMerge">All photos will be together under one name.</p>`,
      onOk: async () => {
        await save("/api/people/merge", { fromID: from.id, intoID: into.id });
        toast(`${personName(from)} and ${personName(into)} are one person now`, { undo: true });
        facesChanged();
        await refreshState();
        goTo(`person-${into.id}`);
      },
    });
    const input = d.body.querySelector("input");
    personPicker(input, {
      source: (v) => searchPeople(v, { exclude: from.id }).map((p) => ({ person: p })),
      onEsc: d.close,
      onPick: ({ person: p }) => {
        into = p;
        input.value = personName(p);
        input.blur();
        $("dlgMerge").innerHTML =
          `Both become <b>${esc(personName(p))}</b>, with ${plural((p.faceCount || 0) + (from.faceCount || 0), "photo", "photos")}.`;
        d.setOk(true);
        d.el.querySelector("[data-ok]").focus();
      },
    });
  },
};
// The photos disappear at once; saving goes on in the background.
function dropFaces(path, message) {
  const p = person(),
    ids = [...view.sel];
  if (!ids.length) return;
  view.faces = view.faces.filter((f) => !view.sel.has(f.faceID));
  view.sel.clear();
  view.last = null;
  patchPerson(p.id, { faceCount: Math.max(0, (p.faceCount || 0) - ids.length) });
  const y = scrollY;
  renderDetail();
  scrollTo(0, y);
  run(path, { personID: p.id, faceIDs: ids }, message(plural(ids.length, "photo", "photos"), personName(p)));
}
$("pDetail").addEventListener("click", (e) => {
  const f = e.target.closest(".face");
  if (f) {
    select(Number(f.dataset.i), e.shiftKey);
    return;
  }
  const b = e.target.closest("[data-act]");
  if (b) ACTIONS[b.dataset.act]();
});

// ---------- Keyboard ----------
document.addEventListener("keydown", (e) => {
  if (!view.active || openDialog || isTextInput(e.target)) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a" && view.id) {
    e.preventDefault();
    view.faces.slice(0, view.shown).forEach((f) => view.sel.add(f.faceID));
    renderDetail();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
  if (e.key === "/" && !view.id) {
    e.preventDefault();
    $("pSearch").focus();
  } else if (e.key === "Escape" && view.id) {
    if (view.sel.size) ACTIONS.clear();
    else goTo("people");
  } else if ((e.key === "Delete" || e.key === "Backspace") && view.sel.size) {
    e.preventDefault();
    ACTIONS.remove();
  }
});

// ---------- View ----------
document.addEventListener("easy-ente:view", (e) => {
  view.active = e.detail.view === "people";
  hidePeek();
  if (!view.active) return;
  const id = e.detail.person;
  $("pList").classList.toggle("hidden", !!id);
  $("pDetail").classList.toggle("hidden", !id);
  if (!id) {
    view.id = null;
    renderList();
  } else if (id !== view.id || !view.faces.length) openPerson(id);
  else loadFaces(); // back from another view, where photos may have been added
});
document.addEventListener("easy-ente:state", () => {
  if (!view.active || appScreen !== "app") return;
  if (!view.id) renderList(false);
  else if (!view.faces.length && library.state?.ready && !view.person) loadFaces();
});
document.addEventListener("easy-ente:undone", () => {
  if (view.active && view.id) loadFaces();
});
