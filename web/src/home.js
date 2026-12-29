// Start page: what is there to do right now, and one click to get going.
import { $, api, avatar, enc, esc, faceImg, fmtBytes, icon, personName, plural, thumbURL } from "./core.js";
import { firstRowURL } from "./faces.js";
import { library, people, undo } from "./library.js";
import { duplicates, compute, markedIn } from "./similar.js";

let active = false,
  first = null,
  sig = "";
$("home").innerHTML =
  `<div class="wrap home"><h1 id="hTitle"></h1><p class="muted lead">Everything you do here is saved in your Ente library and shows up in all your Ente apps.</p><div class="tasks"><a class="task faces-task" href="#faces" id="hFaces"></a><a class="task clean-task" href="#similar" id="hClean"></a></div><div id="hPeople"></div><div id="hRecent"></div></div>`;

function facesTask() {
  const st = library.state;
  if (!st?.ready) return `<h2>Looking for faces …</h2><p>Photos of the same person are being put together.</p>`;
  const n = first?.total ?? st.stats.rows,
    row = first?.rows[0];
  if (!n) return `<h2>Everyone has a name</h2><p>New faces show up here when you add photos.</p>`;
  return `<div class="stack">${(row?.faceIDs || [])
    .slice(0, 3)
    .map((id) => faceImg(id))
    .join("")}</div>
    <h2>Who is this?</h2><p>${plural(n, "group of faces has", "groups of faces have")} no name yet.</p><span class="button primary">Name faces ${icon("next")}</span>`;
}
function cleanTask() {
  if (duplicates.error) return `<h2>Clean up</h2><p>${esc(duplicates.error)}</p>`;
  if (!duplicates.groups) return `<h2>Looking for duplicates …</h2><p>This can take a moment for a large library.</p>`;
  if (!duplicates.groups.length) return `<h2>No duplicates</h2><p>Every photo is one of a kind.</p>`;
  const { groups, bytes } = markedIn("close"),
    pair = groups[0] || duplicates.groups[0];
  const title = !groups.length
    ? "Some photos look alike"
    : bytes
      ? `Free up ${fmtBytes(bytes)}`
      : "Clean up duplicates";
  return `<div class="pair">${pair.files
    .slice(0, 2)
    .map((f) => `<img src="${thumbURL(f.id)}" alt="">`)
    .join("")}</div>
    <h2>${title}</h2><p>${groups.length ? `${plural(groups.length, "photo exists", "photos exist")} more than once.` : `${plural(duplicates.groups.length, "group", "groups")} to look through.`}</p><span class="button primary">Clean up ${icon("next")}</span>`;
}
function render() {
  if (!active) return;
  const ppl = people(),
    recent = library.state?.undo || [];
  const parts = [
    facesTask(),
    cleanTask(),
    ppl
      .slice(0, 12)
      .map((p) => `<a class="person" href="#person-${enc(p.id)}">${avatar(p)}<b>${esc(personName(p))}</b></a>`)
      .join(""),
    recent
      .slice(0, 4)
      .map((u) => u.message)
      .join("\n"),
  ];
  const s = parts.join("\0");
  if (s === sig) return;
  sig = s; // no flicker while polling
  $("hTitle").textContent = "What would you like to do?";
  $("hFaces").innerHTML = parts[0];
  $("hClean").innerHTML = parts[1];
  $("hPeople").innerHTML = ppl.length
    ? `<div class="sec-head"><h2>Your people</h2><a href="#people">All ${ppl.length}</a><a href="#map">Who's with whom</a></div><div class="people strip-people">${parts[2]}</div>`
    : "";
  $("hRecent").innerHTML = recent.length
    ? `<div class="sec-head"><h2>Just changed</h2></div><ul class="recent">${recent
        .slice(0, 4)
        .map((u, i) => `<li>${esc(u.message)}${i ? "" : `<button data-undo>Undo</button>`}</li>`)
        .join("")}</ul>`
    : "";
}
$("hRecent").addEventListener("click", (e) => {
  if (e.target.closest("[data-undo]")) undo();
});

async function update() {
  if (!active) return;
  if (library.state?.ready) {
    try {
      first = await api(firstRowURL());
    } catch {
      /* keep the last one */
    }
  }
  render();
}
document.addEventListener("easy-ente:view", (e) => {
  active = e.detail.view === "home";
  if (!active) return;
  render();
  update();
  if (!duplicates.groups && !duplicates.busy) compute();
});
document.addEventListener("easy-ente:state", update);
document.addEventListener("easy-ente:undone", update);
document.addEventListener("easy-ente:similar", render);
