// Which screen is shown. Login and sync take precedence; "app" shows the view from the address (#people …),
// so the browser's back button works and a link opens a view directly.
import { $ } from "./core.js";

const VIEWS = ["home", "faces", "people", "map", "similar"];
const SCREENS = ["login", "syncing", ...VIEWS];
export let appScreen = null;

// "#person-<id>" is a person's page inside the people view.
export function route() {
  const hash = decodeURIComponent(location.hash.slice(1));
  if (hash.startsWith("person-")) return { view: "people", person: hash.slice(7) };
  return { view: VIEWS.includes(hash) ? hash : "home", person: null };
}

export function show(screen) {
  appScreen = screen;
  const r = route();
  const visible = screen === "app" ? r.view : screen;
  for (const s of SCREENS) $(s).classList.toggle("hidden", s !== visible);
  $("top").classList.toggle("hidden", screen !== "app");
  const tab = r.view === "map" ? "people" : r.view;
  for (const a of document.querySelectorAll("#nav a")) {
    if (a.dataset.view === tab) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  document.dispatchEvent(new CustomEvent("easy-ente:view", { detail: { view: visible, person: r.person } }));
}

history.scrollRestoration = "manual"; // pages start at the top, not where another one was left
export function goTo(hash) {
  location.hash = hash;
}
window.addEventListener("hashchange", () => {
  if (appScreen === "app") {
    show("app");
    window.scrollTo(0, 0);
  }
});
