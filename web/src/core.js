// Shared helpers: API access, formatting, per-browser settings, small HTML pieces.
export const TOKEN = document.querySelector('meta[name="easy-ente-token"]').content;
export const $ = (id) => document.getElementById(id);

export async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "X-Easy-Ente": TOKEN, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { data });
  return data;
}

// ---------- Formatting ----------
export const fmtBytes = (b) => {
  if (b == null) return "?";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) {
    b /= 1024;
    i++;
  }
  return `${b.toFixed(b >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
};
export const fmtDate = (us) =>
  us ? new Date(us / 1000).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }) : "";
export const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
export const nf = (n) => Number(n || 0).toLocaleString("en-US");
export const plural = (n, one, many) => `${nf(n)} ${n === 1 ? one : many}`;
// For searching: no accents, no case.
export const norm = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

// ---------- Settings (localStorage, per browser) ----------
const STORE = "easy-ente";
export const load = (k, d) => {
  try {
    return JSON.parse(localStorage.getItem(STORE + k)) ?? d;
  } catch {
    return d;
  }
};
export const store = (k, v) => {
  try {
    localStorage.setItem(STORE + k, JSON.stringify(v));
  } catch {}
};

// ---------- HTML pieces ----------
export const h = (html) => {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
};
export const enc = encodeURIComponent;
export const faceURL = (id) => `/api/face/${enc(id)}?t=${TOKEN}`;
export const thumbURL = (fileID) => `/api/thumb/${enc(fileID)}?t=${TOKEN}`;
export const originalURL = (fileID) => `/api/original/${enc(fileID)}?t=${TOKEN}`;
export const personName = (p) => (p && p.name && p.name.trim()) || (p && p.hidden ? "Ignored" : "Unnamed");
const initials = (name) =>
  (
    String(name || "?")
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0] || "")
      .join("") || "?"
  ).toUpperCase();
// data-face makes the "see the whole photo" preview work on hover.
export const faceImg = (id, cls = "", { name = "", lazy = true } = {}) =>
  id
    ? `<img class="${cls}" ${lazy ? 'loading="lazy"' : ""} src="${esc(faceURL(id))}" data-face="${esc(id)}" alt="" draggable="false">`
    : `<span class="${cls} noface">${esc(initials(name))}</span>`;
export const avatar = (p, cls = "") => faceImg(p.avatarFaceID, `round ${cls}`, { name: p.name });

const PATHS = {
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v5M14 11v5"/>',
  blur: '<path d="M3 3l18 18M10.6 5.2A9.8 9.8 0 0112 5c5 0 8.5 4.5 9.5 7a13 13 0 01-2.6 3.7M6.3 6.8A13.4 13.4 0 002.500 12c1 2.500 4.500 7 9.500 7a9.600 9.600 0 004.300-1"/>',
  expand: '<path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/>',
  options: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  next: '<path d="M9 5l7 7-7 7"/>',
  search: '<circle cx="11" cy="11" r="6.500"/><path d="M16 16l4.500 4.500"/>',
  pencil: '<path d="M4 20l1-4L16.500 4.500l3 3L8 19z"/>',
  sync: '<path d="M20 11a8 8 0 00-14.500-3.500L3.500 10M4 13a8 8 0 0014.500 3.500l2-2.500M3.500 5v5h5M20.500 19v-5h-5"/>',
};
export const icon = (name) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${PATHS[name]}</svg>`;

export const isTextInput = (el) =>
  !!el &&
  (el.isContentEditable ||
    el.tagName === "TEXTAREA" ||
    (el.tagName === "INPUT" && !["checkbox", "radio", "range", "button", "submit"].includes(el.type)));
export const IS_MAC = /Mac/.test(navigator.platform);
