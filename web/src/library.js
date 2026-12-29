// People and faces shared by all views: state from the server, saving changes, undo.
import { createChangeLog } from "./changes.js";
import { api, isTextInput, norm } from "./core.js";
import { appScreen, route } from "./nav.js";
import { closePops, openDialog, setUndoHandler, toast, undoOffered } from "./ui.js";

export const library = { state: null, error: "" };
const changed = () => document.dispatchEvent(new CustomEvent("easy-ente:state"));

// ---------- State ----------
export async function refreshState() {
  await idle(); // while a change is being saved the server answers "not ready"
  try {
    const st = await api("/api/faces/state");
    if (isSaving()) return;
    library.state = st;
    library.error = "";
  } catch (err) {
    library.error = err.message;
  }
  changed();
}
let pollT = null;
export function startPolling() {
  clearTimeout(pollT);
  tick();
}
async function tick() {
  if (appScreen !== "app") return;
  if (!document.hidden) await refreshState();
  clearTimeout(pollT);
  pollT = setTimeout(tick, library.state?.ready ? 5000 : 1000);
}

export const people = () =>
  (library.state?.people || []).filter((p) => !p.hidden).sort((a, b) => (b.faceCount || 0) - (a.faceCount || 0));
export const ignoredPeople = () =>
  (library.state?.people || []).filter((p) => p.hidden).sort((a, b) => (b.faceCount || 0) - (a.faceCount || 0));
export const personById = (id) => (library.state?.people || []).find((p) => p.id === id);
export function patchPerson(id, patch) {
  if (!library.state) return;
  const list = library.state.people || [];
  library.state = {
    ...library.state,
    people: list.some((p) => p.id === id)
      ? list.map((p) => (p.id === id ? { ...p, ...patch } : p))
      : [...list, { id, hidden: false, faceCount: 0, ...patch }],
  };
}
const NO_MATCH = 9;
// Best matches first: name starts with the query, then any word does, then anywhere.
export function searchPeople(q, { exclude = null, limit = 6 } = {}) {
  const n = norm(q),
    list = people().filter((p) => p.id !== exclude);
  if (!n) return list.slice(0, limit);
  const rank = (p) => {
    const name = norm(p.name);
    if (name.startsWith(n)) return 0;
    if (name.split(/[\s-]+/).some((word) => word.startsWith(n))) return 1;
    return name.includes(n) ? 2 : NO_MATCH;
  };
  return list
    .map((p) => ({ p, rank: rank(p) }))
    .filter((x) => x.rank < NO_MATCH)
    .sort((a, b) => a.rank - b.rank)
    .map((x) => x.p)
    .slice(0, limit);
}

// ---------- Saving ----------
// Saving takes two server round trips, so changes are queued (changes.js) and the screen moves on at once.
const changes = createChangeLog({
  send: api,
  onIdle: () => document.dispatchEvent(new CustomEvent("easy-ente:saved")),
});
export const { save, isSaving, idle } = changes;
window.addEventListener("beforeunload", (e) => {
  if (isSaving()) {
    e.preventDefault();
    e.returnValue = "";
  }
});
export function notSaved(err, more = "") {
  const text = err.data?.undoID ? `Only partly saved: ${err.message}` : `Not saved: ${err.message}`;
  toast(more ? `${text}. ${more}` : text, { error: true });
}

// ---------- Undo ----------
export async function undo() {
  if (!changes.canUndo() && library.state?.undo && !library.state.undo.length) {
    toast("Nothing to undo.");
    return;
  }
  const undone = (keys, restored) =>
    document.dispatchEvent(new CustomEvent("easy-ente:undone", { detail: { keys, restored } }));
  const { restored, done } = changes.undo();
  toast(restored ? "Undone" : "Undoing …", restored ? {} : { ms: 20000 });
  try {
    const res = await done;
    if (!restored) toast(res.message || "Undone");
    if (isSaving()) return;
    await refreshState();
    undone(res.restoredKeys || [], restored);
  } catch (err) {
    toast(`Couldn't undo: ${err.message}`, { error: true });
    undone([], false);
  }
}
// Z works where faces are named and corrected, and everywhere else while the message offers it.
document.addEventListener("keydown", (e) => {
  if (e.key.toLowerCase() !== "z" || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
  if (appScreen !== "app" || openDialog || isTextInput(e.target) || e.target.matches?.("select")) return;
  if (!["faces", "people"].includes(route().view) && !undoOffered()) return;
  e.preventDefault();
  closePops();
  undo();
});
setUndoHandler(undo);
