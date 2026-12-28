// Which screen is shown. "main" = the app is usable; which section it then shows
// depends on the chosen view (nav). Login/sync screens always take precedence.
import { $, load, store } from "./core.js";

const VIEWS = ["main", "faces", "people", "map"];
// A link like …/#faces, #people or #map opens that view directly.
const hashView = { "#faces": "faces", "#people": "people", "#map": "map", "#similar": "main" }[location.hash];
export let currentView = hashView || (VIEWS.includes(load(":view", "main")) ? load(":view", "main") : "main");
export let appScreen = null;

export function show(id) {
  appScreen = id;
  const sec = id === "main" ? currentView : id;
  for (const s of ["login", "syncing", ...VIEWS]) $(s).classList.toggle("hidden", s !== sec);
  $("nav").classList.toggle("hidden", id !== "main");
  for (const b of document.querySelectorAll("#nav [data-view]")) b.classList.toggle("on", b.dataset.view === currentView);
  document.dispatchEvent(new CustomEvent("easy-ente:view", { detail: sec }));
}

let navHandler = () => show("main");
export const onNavigate = (fn) => { navHandler = fn; };

// goTo switches the view (like clicking the nav); only has an effect once the app is usable.
export function goTo(view) {
  if (!VIEWS.includes(view) || view === currentView) return;
  currentView = view; store(":view", view);
  history.replaceState(null, "", view === "main" ? location.pathname : "#" + view);
  if (appScreen === "main") navHandler(view);
}

$("nav").addEventListener("click", (e) => {
  const b = e.target.closest("[data-view]"); if (!b) return;
  b.blur();
  goTo(b.dataset.view);
});
