// Shared UI: toast, dialog, popover menus, person search field, photo preview on hover.
import { $, api, enc, esc, faceImg, fmtDate, h, nf, originalURL, personName, thumbURL } from "./core.js";

// ---------- Toast ----------
const toastEl = h(
  `<div class="toast hidden" role="status" aria-live="polite"><span></span><button data-undo>Undo <kbd>Z</kbd></button></div>`,
);
document.body.appendChild(toastEl);
let toastT = null,
  onUndo = () => {};
export const setUndoHandler = (fn) => {
  onUndo = fn;
};
export function toast(msg, { undo = false, error = false, ms } = {}) {
  toastEl.querySelector("span").textContent = msg;
  toastEl.querySelector("[data-undo]").classList.toggle("hidden", !undo);
  toastEl.classList.toggle("error", error);
  toastEl.classList.remove("hidden");
  clearTimeout(toastT);
  toastT = setTimeout(hideToast, ms ?? (undo ? 8000 : error ? 10000 : 4000));
}
function hideToast() {
  toastEl.classList.add("hidden");
}
// Whether an "Undo" button is on screen right now.
export const undoOffered = () =>
  !toastEl.matches(".hidden") && !toastEl.querySelector("[data-undo]").matches(".hidden");
toastEl.querySelector("[data-undo]").addEventListener("click", () => onUndo());

// ---------- Dialog ----------
export let openDialog = null;
export function dialog({
  title,
  body = "",
  okText = "OK",
  cancelText = "Cancel",
  danger = false,
  okDisabled = false,
  onOk = null,
}) {
  if (openDialog) openDialog.close();
  const before = document.activeElement;
  const el = h(`<div class="modal"><div class="dialog" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <h2>${esc(title)}</h2><div class="dialog-body"></div><p class="err"></p>
      <div class="dialog-actions"><button data-no>${esc(cancelText)}</button>
        <button class="${danger ? "danger" : "primary"}" data-ok>${esc(okText)}</button></div>
    </div></div>`);
  document.body.appendChild(el);
  let label = okText;
  const ok = el.querySelector("[data-ok]"),
    err = el.querySelector(".err");
  const ctl = {
    el,
    closed: false,
    onOk,
    body: el.querySelector(".dialog-body"),
    setBody(html) {
      ctl.body.innerHTML = html;
    },
    setError(msg) {
      err.textContent = msg || "";
    },
    setOk(enabled, text) {
      ok.disabled = !enabled;
      if (text) ok.textContent = label = text;
    },
    hideOk() {
      ok.classList.add("hidden");
      el.querySelector("[data-no]").textContent = "Close";
    },
    close() {
      if (ctl.closed) return;
      ctl.closed = true;
      el.remove();
      if (openDialog === ctl) openDialog = null;
      if (before?.isConnected) before.focus();
    },
    async ok() {
      if (ok.disabled || ok.classList.contains("hidden") || !ctl.onOk) return;
      label = ok.textContent;
      ok.disabled = true;
      ok.textContent = "One moment …";
      ctl.setError("");
      try {
        await ctl.onOk(ctl);
        ctl.close();
      } catch (e) {
        ctl.setError(e.message);
      }
      ok.disabled = false;
      if (ok.textContent === "One moment …") ok.textContent = label;
    },
  };
  if (typeof body === "string") ctl.setBody(body);
  else ctl.body.appendChild(body);
  ok.disabled = okDisabled;
  ok.addEventListener("click", ctl.ok);
  el.querySelector("[data-no]").addEventListener("click", ctl.close);
  el.addEventListener("mousedown", (e) => {
    if (e.target === el) ctl.close();
  });
  el.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      ctl.close();
    }
    if (e.key === "Tab") {
      // keep the focus inside
      const f = [...el.querySelectorAll("button:not(:disabled):not(.hidden), input")];
      const edge = e.shiftKey ? f[0] : f[f.length - 1];
      if (document.activeElement === edge) {
        e.preventDefault();
        (e.shiftKey ? f[f.length - 1] : f[0]).focus();
      }
    }
  });
  openDialog = ctl;
  (el.querySelector("input") || (danger || okDisabled ? el.querySelector("[data-no]") : ok)).focus();
  return ctl;
}

// ---------- Popover menus: <button data-pop="id"> toggles #id ----------
const pops = () => document.querySelectorAll(".pop:not(.hidden)");
export const closePops = () => {
  const open = [...pops()];
  for (const p of open) {
    p.classList.add("hidden");
    document.querySelector(`[data-pop="${p.id}"]`)?.setAttribute("aria-expanded", "false");
  }
  return open.length > 0;
};
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-pop]");
  if (btn) {
    const pop = $(btn.dataset.pop),
      opening = pop.classList.contains("hidden");
    closePops();
    pop.classList.toggle("hidden", !opening);
    btn.setAttribute("aria-expanded", String(opening));
  } else if (!e.target.closest(".pop") || e.target.closest(".pop [data-close]")) closePops();
});
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key === "Escape" && closePops()) e.stopImmediatePropagation();
  },
  true,
);

// ---------- Person search field ----------
// source(q) → items ({person} or {create: name}); onPick(item).
export function personPicker(input, { source, onPick, onEsc = () => input.blur() }) {
  const dd = h(`<div class="dd hidden" role="listbox"></div>`);
  input.after(dd);
  let items = [],
    idx = 0;
  const draw = () => {
    dd.innerHTML = items
      .map(
        (it, i) =>
          `<div class="dd-item" role="option" aria-selected="${i === idx}" data-i="${i}">${
            it.create
              ? `<span class="dd-face noface">+</span><span>Add <b>${esc(it.create)}</b> as a new person</span>`
              : `${faceImg(it.person.avatarFaceID, "dd-face", { name: it.person.name })}<span>${esc(personName(it.person))}</span><small>${nf(it.person.faceCount)}</small>`
          }<kbd>Enter</kbd></div>`,
      )
      .join("");
    dd.classList.toggle("hidden", !items.length);
  };
  const update = () => {
    items = source(input.value);
    idx = 0;
    draw();
  };
  input.addEventListener("input", update);
  input.addEventListener("focus", update);
  input.addEventListener("blur", () => dd.classList.add("hidden"));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Tab") return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (input.value) {
        input.value = "";
        update();
      } else onEsc();
      return;
    }
    e.stopPropagation(); // shortcuts never fire while typing
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      idx = Math.max(0, Math.min(items.length - 1, idx + (e.key === "ArrowDown" ? 1 : -1)));
      draw();
    } else if (e.key === "Enter" && !e.repeat) {
      e.preventDefault();
      if (items[idx]) onPick(items[idx]);
    }
  });
  dd.addEventListener("mousedown", (e) => {
    e.preventDefault(); // keep the focus until the pick is handled
    const it = e.target.closest("[data-i]");
    if (it) onPick(items[Number(it.dataset.i)]);
  });
}

// ---------- Whole photo on hover ----------
const popEl = h(`<div class="peek hidden"></div>`);
document.body.appendChild(popEl);
const contexts = new Map(); // faceID → Promise<context>
let hoverEl = null,
  hoverT = null;
function faceContext(id) {
  if (!contexts.has(id)) {
    const p = api(`/api/face-context/${enc(id)}`);
    p.catch(() => contexts.delete(id));
    contexts.set(id, p);
  }
  return contexts.get(id);
}
export function hidePeek() {
  clearTimeout(hoverT);
  hoverT = null;
  hoverEl = null;
  popEl.classList.add("hidden");
}
function place(anchor) {
  const r = anchor.getBoundingClientRect(),
    w = popEl.offsetWidth,
    ph = popEl.offsetHeight;
  if (anchor.closest(".sugs")) {
    // never cover the other answers
    const right = anchor.closest(".sugs").lastElementChild.getBoundingClientRect().right + 14;
    popEl.style.left = `${Math.max(right + w < innerWidth - 8 ? right : 0, 0) || innerWidth - w - 16}px`;
    popEl.style.top = right + w < innerWidth - 8 ? `${r.top}px` : `${innerHeight - ph - 12}px`;
    return;
  }
  let left = r.right + 14;
  if (left + w > innerWidth - 8) left = Math.max(8, r.left - w - 14);
  popEl.style.left = `${left}px`;
  popEl.style.top = `${Math.min(Math.max(8, r.top + r.height / 2 - ph / 2), Math.max(8, innerHeight - ph - 8))}px`;
}
async function peek(img) {
  let c;
  try {
    c = await faceContext(img.dataset.face);
  } catch {
    return;
  }
  if (hoverEl !== img || !img.isConnected) return;
  const b = c.box || {};
  popEl.innerHTML = `<div class="peek-img"><img src="${esc(thumbURL(c.fileID))}" alt="">${b.w ? `<i style="left:${b.x * 100}%;top:${b.y * 100}%;width:${b.w * 100}%;height:${b.h * 100}%"></i>` : ""}</div>
    <b>${esc(fmtDate(c.creationTime) || "Unknown date")}</b><span>${esc((c.albums || []).join(", ") || c.title)}</span>`;
  popEl.classList.remove("hidden");
  popEl.querySelector("img").addEventListener("load", () => {
    if (hoverEl === img) place(img);
  });
  place(img);
}
document.addEventListener("mouseover", (e) => {
  const img =
    e.target.closest?.("[data-peek] img[data-face]") ||
    e.target.closest?.("[data-peek]")?.querySelector("img[data-face]") ||
    null;
  if (img === hoverEl) return;
  hidePeek();
  if (!img) return;
  hoverEl = img;
});
// Only a mouse that moves asks for the preview; a new face loading under a resting one doesn't.
document.addEventListener(
  "mousemove",
  (e) => {
    if (!hoverEl || hoverT || !(e.movementX || e.movementY)) return;
    const img = hoverEl;
    hoverT = setTimeout(() => peek(img), 600);
  },
  { passive: true },
);
window.addEventListener("scroll", hidePeek, { passive: true });
document.addEventListener("mousedown", () => {
  clearTimeout(hoverT);
  popEl.classList.add("hidden");
});

// ---------- Full-size photo ----------
const box = h(
  `<div class="modal lightbox hidden" role="dialog" aria-modal="true" aria-label="Photo"><figure><img alt=""><figcaption></figcaption></figure></div>`,
);
document.body.appendChild(box);
export const photoOpen = () => !box.classList.contains("hidden");
const closePhoto = () => {
  box.classList.add("hidden");
  box.querySelector("img").removeAttribute("src");
};
export function openPhoto(id, caption) {
  const img = box.querySelector("img"),
    cap = box.querySelector("figcaption");
  img.src = thumbURL(id);
  cap.textContent = `${caption} · loading full size …`;
  box.dataset.id = id;
  box.classList.remove("hidden");
  const full = new Image();
  const current = () => photoOpen() && box.dataset.id === String(id);
  full.onload = () => {
    if (current()) {
      img.src = full.src;
      cap.textContent = caption;
    }
  };
  full.onerror = () => {
    if (current()) cap.textContent = `${caption} · full size can't be shown, this is the preview`;
  };
  full.src = originalURL(id);
}
box.addEventListener("click", closePhoto);
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key === "Escape" && photoOpen()) {
      e.stopImmediatePropagation();
      closePhoto();
    }
  },
  true,
);

// ---------- "Everyone | Who's with whom", above the list and the map ----------
const tab = (href, text, current) => `<a href="${href}" ${current ? 'aria-current="page"' : ""}>${text}</a>`;
export const peopleTabs = (on) =>
  `<nav class="seg" aria-label="Show people as">${tab("#people", "Everyone", on === "people")}${tab("#map", "Who's with whom", on === "map")}</nav>`;
