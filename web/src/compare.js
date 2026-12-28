// Side-by-side comparison of two files of a group (divider, zoom, pan).
import { TOKEN, $, fmtBytes, esc } from "./core.js";
import { groups, isMarked } from "./similar.js";

const cmp = { files: [], a: null, b: null, split: 0.5, scale: 1, tx: 0, ty: 0, mode: "fit" };
const fileById = (id) => cmp.files.find((f) => f.id === id);
const describeFile = (f) => `${f.size ? fmtBytes(f.size) : "?"}${f.width ? ` · ${f.width}×${f.height}` : ""} · ${f.title}`;

export function openCompare(ids) {
  const all = groups.flatMap((g) => g.files);
  cmp.files = ids.map((id) => all.find((f) => f.id === id)).filter(Boolean);
  // Default: kept file on the left, the largest file marked for deletion on the right.
  const kept = cmp.files.filter((f) => !isMarked(f));
  const left = kept[0] ?? cmp.files[0];
  const others = cmp.files.filter((f) => f !== left).sort((x, y) => (y.size || 0) - (x.size || 0));
  cmp.a = left.id; cmp.b = (others[0] ?? left).id;
  for (const sel of ["cmpA", "cmpB"]) {
    $(sel).innerHTML = cmp.files.map((f) => `<option value="${f.id}">${esc(describeFile(f))}${isMarked(f) ? " (delete)" : " (keep)"}</option>`).join("");
  }
  $("cmp").classList.remove("hidden");
  cmp.split = 0.5;
  loadCompare();
}

function loadSide(side) {
  const id = side === "a" ? cmp.a : cmp.b;
  const img = $(side === "a" ? "cmpImgA" : "cmpImgB");
  const label = $(side === "a" ? "cmpLabelA" : "cmpLabelB");
  const f = fileById(id);
  $(side === "a" ? "cmpA" : "cmpB").value = id;
  const text = (state) => `<b>${f.size ? fmtBytes(f.size) : "size ?"}</b>${f.width ? ` · ${f.width}×${f.height}` : ""}<br>${esc(f.title)}<br>${state}`;
  label.innerHTML = text("Preview – loading original …");
  img.dataset.natural = "";
  img.src = `/api/thumb/${id}?t=${TOKEN}`;
  fetch(`/api/original/${id}?t=${TOKEN}`, { headers: { "X-Easy-Ente": TOKEN } }).then(async (res) => {
    if (!res.ok) throw new Error(await res.text());
    const converted = res.headers.get("X-Converted") === "1";
    const url = URL.createObjectURL(await res.blob());
    const full = new Image();
    full.onload = () => {
      if ((side === "a" ? cmp.a : cmp.b) !== id) return URL.revokeObjectURL(url);
      if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src);
      img.src = url;
      img.dataset.natural = `${full.naturalWidth}x${full.naturalHeight}`;
      label.innerHTML = text(`Original ${full.naturalWidth}×${full.naturalHeight}${converted ? " (converted for display)" : ""}`);
      if (cmp.mode !== "fit") setZoom(cmp.mode);
    };
    full.onerror = () => { label.innerHTML = text("Original can't be displayed – showing preview"); };
    full.src = url;
  }).catch((err) => { label.innerHTML = text("Error: " + esc(String(err.message).slice(0, 120))); });
}

function loadCompare() { loadSide("a"); loadSide("b"); setZoom("fit"); }

function applyTransform() {
  const t = `translate(${cmp.tx}px, ${cmp.ty}px) scale(${cmp.scale})`;
  for (const st of document.querySelectorAll(".cmp-stage")) st.style.transform = t;
  const pct = cmp.split * 100;
  $("cmpLayerB").style.clipPath = `inset(0 0 0 ${pct}%)`;
  $("cmpDivider").style.left = `${pct}%`;
}

// Size at which a "contain"-fitted image of natural size (w,h) is drawn at scale 1.
function fittedWidth(w, h) {
  const v = $("cmpView").getBoundingClientRect();
  return Math.max(1, Math.min(v.width, (v.height * w) / h));
}

function setZoom(mode) {
  cmp.mode = mode;
  for (const b of document.querySelectorAll("[data-zoom-mode]")) b.classList.toggle("on", b.dataset.zoomMode === mode);
  const v = $("cmpView").getBoundingClientRect();
  if (mode === "fit") { cmp.scale = 1; cmp.tx = 0; cmp.ty = 0; applyTransform(); return; }
  // 1:1 relative to the larger (usually uncompressed) image.
  let best = null;
  for (const img of [$("cmpImgA"), $("cmpImgB")]) {
    const [w, h] = (img.dataset.natural || "").split("x").map(Number);
    if (w && (!best || w > best[0])) best = [w, h];
  }
  if (!best) { const f = fileById(cmp.b); best = f.width ? [f.width, f.height] : [v.width * 2, v.height * 2]; }
  const target = (best[0] / fittedWidth(best[0], best[1])) * Number(mode) / (window.devicePixelRatio || 1);
  zoomAt(target, v.width / 2, v.height / 2, true);
}

function zoomAt(newScale, cx, cy, absolute) {
  const s = Math.min(40, Math.max(1, newScale));
  // Keep the point under the cursor fixed.
  cmp.tx = cx - ((cx - cmp.tx) * s) / cmp.scale;
  cmp.ty = cy - ((cy - cmp.ty) * s) / cmp.scale;
  cmp.scale = s;
  if (s === 1) { cmp.tx = 0; cmp.ty = 0; }
  if (!absolute) { cmp.mode = "custom"; for (const b of document.querySelectorAll("[data-zoom-mode]")) b.classList.remove("on"); }
  applyTransform();
}

(() => {
  const view = $("cmpView");
  let drag = null;
  view.addEventListener("pointerdown", (e) => {
    const r = view.getBoundingClientRect();
    const onDivider = Math.abs(e.clientX - (r.left + cmp.split * r.width)) < 22;
    drag = onDivider ? { kind: "split" } : { kind: "pan", x: e.clientX - cmp.tx, y: e.clientY - cmp.ty };
    if (!onDivider) view.classList.add("panning");
    view.setPointerCapture(e.pointerId);
  });
  view.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const r = view.getBoundingClientRect();
    if (drag.kind === "split") cmp.split = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    else { cmp.tx = e.clientX - drag.x; cmp.ty = e.clientY - drag.y; }
    applyTransform();
  });
  const end = () => { drag = null; view.classList.remove("panning"); };
  view.addEventListener("pointerup", end);
  view.addEventListener("pointercancel", end);
  view.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = view.getBoundingClientRect();
    zoomAt(cmp.scale * Math.exp(-e.deltaY * 0.0025), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });
  window.addEventListener("resize", () => { if (!$("cmp").classList.contains("hidden")) setZoom(cmp.mode === "custom" ? "fit" : cmp.mode); });
})();

for (const b of document.querySelectorAll("[data-zoom-mode]")) b.addEventListener("click", () => setZoom(b.dataset.zoomMode));
$("cmpA").addEventListener("change", () => { cmp.a = Number($("cmpA").value); loadSide("a"); });
$("cmpB").addEventListener("change", () => { cmp.b = Number($("cmpB").value); loadSide("b"); });
function swapSides() { [cmp.a, cmp.b] = [cmp.b, cmp.a]; loadSide("a"); loadSide("b"); }
$("cmpSwap").addEventListener("click", swapSides);
function closeCompare() {
  $("cmp").classList.add("hidden");
  for (const id of ["cmpImgA", "cmpImgB"]) { const img = $(id); if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src); img.removeAttribute("src"); }
}
$("cmpClose").addEventListener("click", closeCompare);
document.addEventListener("keydown", (e) => {
  if ($("cmp").classList.contains("hidden")) return;
  if (e.key === "Escape") closeCompare();
  else if (e.key === "s" || e.key === "S") swapSides();
  else if (e.key === "ArrowLeft") { cmp.split = Math.max(0, cmp.split - 0.05); applyTransform(); }
  else if (e.key === "ArrowRight") { cmp.split = Math.min(1, cmp.split + 0.05); applyTransform(); }
});
