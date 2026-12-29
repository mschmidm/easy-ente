// Side-by-side comparison of two files of a group (divider, zoom, pan).
import { $, TOKEN, esc, fmtBytes, originalURL, thumbURL } from "./core.js";

const cmp = { files: [], trash: [], a: null, b: null, split: 0.5, scale: 1, tx: 0, ty: 0, mode: "fit" };
const fileById = (id) => cmp.files.find((f) => f.id === id);

export function openCompare(files, trash, onKeep) {
  cmp.files = files;
  cmp.trash = trash;
  cmp.onKeep = onKeep;
  // The photo that stays on the left, the largest of the others on the right.
  const left = files.find((f) => !trash.includes(f)) ?? files[0];
  const right = files.filter((f) => f !== left).sort((x, y) => (y.size || 0) - (x.size || 0))[0] ?? left;
  cmp.a = left.id;
  cmp.b = right.id;
  for (const sel of ["cmpA", "cmpB"]) {
    $(sel).innerHTML = files
      .map(
        (f) =>
          `<option value="${f.id}">${f.size ? fmtBytes(f.size) : "?"} · ${esc(f.title)}${trash.includes(f) ? " (trash)" : ""}</option>`,
      )
      .join("");
    $(sel).classList.toggle("hidden", files.length < 3); // with two photos there is nothing to choose
  }
  $("cmp").classList.remove("hidden");
  $("cmpClose").focus();
  cmp.split = 0.5;
  loadCompare();
}

const SIDES = {
  a: { img: $("cmpImgA"), label: $("cmpLabelA"), select: $("cmpA") },
  b: { img: $("cmpImgB"), label: $("cmpLabelB"), select: $("cmpB") },
};
function releaseImage(img) {
  if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src);
  img.removeAttribute("src");
}

function labelHTML(f, note) {
  const size = f.width ? ` · ${f.width} × ${f.height}` : "",
    trash = cmp.trash.includes(f) ? " · goes to the trash" : "";
  return `<b>${f.size ? fmtBytes(f.size) : "Size unknown"}</b>${size}<br>${esc(f.title)}${trash}${note ? `<br>${esc(note)}` : ""}<br>
    <button class="primary" data-keep="${f.id}">Keep only this one</button>`;
}

// Shows the preview at once and the full size when it has arrived. By then another photo may have been
// picked for this side; its label (with "Keep only this one") must not be replaced.
let loads = 0;
async function loadSide(side) {
  const { img, label, select } = SIDES[side],
    f = fileById(cmp[side]);
  const load = (SIDES[side].load = ++loads),
    current = () => SIDES[side].load === load;
  const note = (text) => {
    if (current()) label.innerHTML = labelHTML(f, text);
  };
  select.value = f.id;
  note("Loading full size …");
  releaseImage(img);
  img.dataset.natural = "";
  img.src = thumbURL(f.id);
  let blob;
  try {
    const res = await fetch(originalURL(f.id), { headers: { "X-Easy-Ente": TOKEN } });
    if (!res.ok) throw new Error(await res.text());
    blob = await res.blob();
  } catch (err) {
    note(`Full size didn't load: ${String(err.message).slice(0, 120)}`);
    return;
  }
  if (!current()) return;
  const url = URL.createObjectURL(blob),
    full = new Image();
  full.onload = () => {
    if (!current()) {
      URL.revokeObjectURL(url);
      return;
    }
    img.src = url;
    img.dataset.natural = `${full.naturalWidth}x${full.naturalHeight}`;
    note("");
    if (cmp.mode !== "fit") setZoom(cmp.mode);
  };
  full.onerror = () => {
    URL.revokeObjectURL(url);
    note("Full size can't be shown, this is the preview");
  };
  full.src = url;
}

function loadCompare() {
  loadSide("a");
  loadSide("b");
  setZoom("fit");
}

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
  if (mode === "fit") {
    cmp.scale = 1;
    cmp.tx = 0;
    cmp.ty = 0;
    applyTransform();
    return;
  }
  // 1:1 relative to the larger (usually uncompressed) image.
  let best = null;
  for (const img of [$("cmpImgA"), $("cmpImgB")]) {
    const [w, h] = (img.dataset.natural || "").split("x").map(Number);
    if (w && (!best || w > best[0])) best = [w, h];
  }
  if (!best) {
    const f = fileById(cmp.b);
    best = f.width ? [f.width, f.height] : [v.width * 2, v.height * 2];
  }
  const target = ((best[0] / fittedWidth(best[0], best[1])) * Number(mode)) / (window.devicePixelRatio || 1);
  zoomAt(target, v.width / 2, v.height / 2, true);
}

function zoomAt(newScale, cx, cy, absolute) {
  const s = Math.min(40, Math.max(1, newScale));
  // Keep the point under the cursor fixed.
  cmp.tx = cx - ((cx - cmp.tx) * s) / cmp.scale;
  cmp.ty = cy - ((cy - cmp.ty) * s) / cmp.scale;
  cmp.scale = s;
  if (s === 1) {
    cmp.tx = 0;
    cmp.ty = 0;
  }
  if (!absolute) {
    cmp.mode = "custom";
    for (const b of document.querySelectorAll("[data-zoom-mode]")) b.classList.remove("on");
  }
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
    else {
      cmp.tx = e.clientX - drag.x;
      cmp.ty = e.clientY - drag.y;
    }
    applyTransform();
  });
  const end = () => {
    drag = null;
    view.classList.remove("panning");
  };
  view.addEventListener("pointerup", end);
  view.addEventListener("pointercancel", end);
  view.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const r = view.getBoundingClientRect();
      zoomAt(cmp.scale * Math.exp(-e.deltaY * 0.0025), e.clientX - r.left, e.clientY - r.top);
    },
    { passive: false },
  );
  window.addEventListener("resize", () => {
    if (!$("cmp").classList.contains("hidden")) setZoom(cmp.mode === "custom" ? "fit" : cmp.mode);
  });
})();

for (const b of document.querySelectorAll("[data-zoom-mode]"))
  b.addEventListener("click", () => setZoom(b.dataset.zoomMode));
$("cmpA").addEventListener("change", () => {
  cmp.a = Number($("cmpA").value);
  loadSide("a");
});
$("cmpB").addEventListener("change", () => {
  cmp.b = Number($("cmpB").value);
  loadSide("b");
});
function swapSides() {
  [cmp.a, cmp.b] = [cmp.b, cmp.a];
  loadSide("a");
  loadSide("b");
}
$("cmpSwap").addEventListener("click", swapSides);
function closeCompare() {
  $("cmp").classList.add("hidden");
  for (const side of Object.values(SIDES)) {
    side.load = 0;
    releaseImage(side.img);
  }
}
$("cmpClose").addEventListener("click", closeCompare);
document.addEventListener("keydown", (e) => {
  if ($("cmp").classList.contains("hidden")) return;
  if (e.key === "Escape") {
    e.stopImmediatePropagation();
    closeCompare();
  } else if (e.key === "s" || e.key === "S") swapSides();
  else if (e.key === "ArrowLeft") {
    cmp.split = Math.max(0, cmp.split - 0.05);
    applyTransform();
  } else if (e.key === "ArrowRight") {
    cmp.split = Math.min(1, cmp.split + 0.05);
    applyTransform();
  }
});
$("cmpView").addEventListener(
  "pointerdown",
  (e) => {
    if (e.target.closest("[data-keep]")) e.stopImmediatePropagation();
  },
  true,
);
$("cmpView").addEventListener("click", (e) => {
  const b = e.target.closest("[data-keep]");
  if (b) {
    cmp.onKeep(Number(b.dataset.keep));
    closeCompare();
  }
});
