// Shared helpers: API access, formatting, per-browser settings.
export const TOKEN = document.querySelector('meta[name="easy-ente-token"]').content;
export const $ = (id) => document.getElementById(id);

export async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "X-Easy-Ente": TOKEN, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export const fmtBytes = (b) => {
  if (b == null) return "?";
  const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(b >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
};
export const fmtDate = (us) => us ? new Date(us / 1000).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }) : "";
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Settings survive a page reload (localStorage, per browser).
const STORE = "easy-ente";
export const load = (k, d) => { try { return JSON.parse(localStorage.getItem(STORE + k)) ?? d; } catch { return d; } };
export const store = (k, v) => { try { localStorage.setItem(STORE + k, JSON.stringify(v)); } catch {} };
