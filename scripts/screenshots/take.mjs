// Takes the README screenshots again: node scripts/screenshots/take.mjs [start faces people map similar]
// Uses the built-in demo with AI-generated people, never a real library.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openBrowser } from "./browser.mjs";
import { loadImages } from "./images.mjs";
import { startProxy } from "./proxy.mjs";

const ROOT = path.join(import.meta.dirname, "../..");
const IMAGES = path.join(ROOT, "docs/demo-images"),
  OUT = path.join(ROOT, "docs/screenshots");
const DEMO_PORT = 8798,
  PORT = 8797; // away from the app's own port
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Goes to the group with the most suggestions; that one tells the most.
async function showBestGroup() {
  const wait = () => new Promise((resolve) => setTimeout(resolve, 60));
  const press = (key) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  const count = document.querySelectorAll("[data-jump]").length;
  let best = 0,
    most = 0;
  for (let i = 0; i < count; i++) {
    const suggestions = document.querySelectorAll(".sug").length,
      photos = document.querySelectorAll("[data-off]").length;
    if (photos > 3 && suggestions > most) [best, most] = [i, suggestions];
    press("ArrowRight");
    await wait();
  }
  for (let i = 0; i < count; i++) press("ArrowLeft");
  for (let i = 0; i < best; i++) press("ArrowRight");
}

const SHOTS = {
  start: { hash: "home", ready: ".faces-task img, .clean-task img" },
  faces: { hash: "faces", ready: ".sug", prepare: showBestGroup },
  people: { hash: "people", ready: "#pGrid .person" },
  map: { hash: "map", ready: "#mStage canvas", settle: 3000 }, // people find their places
  similar: { hash: "similar", ready: ".group" },
};
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SHOTS);
const unknown = names.find((name) => !SHOTS[name]);
if (unknown) throw new Error(`Unknown screenshot "${unknown}"; there are: ${Object.keys(SHOTS).join(", ")}`);

const images = await loadImages(IMAGES);
console.log("Building the app …");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "easy-ente-demo-")),
  binary = path.join(temp, "easy-ente");
let demo, proxy, browser;
try {
  execFileSync("go", ["generate"], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
  execFileSync("go", ["build", "-tags", "nodynamic", "-o", binary, "."], { cwd: ROOT, stdio: "inherit" });
  demo = spawn(binary, ["-demo", "-no-open", "-port", String(DEMO_PORT)], { stdio: "ignore" });
  proxy = await startProxy({ port: PORT, demoPort: DEMO_PORT, images, dir: IMAGES });
  browser = await openBrowser({ width: 1280, height: 800, scale: 1.6 });

  const url = `http://127.0.0.1:${PORT}/`;
  for (let i = 0; !(await fetch(url).catch(() => null))?.ok; i++) {
    if (i === 50) throw new Error("The demo doesn't start.");
    await pause(100);
  }
  await browser.open(url);
  await browser.waitFor(`location.href.startsWith("${url}") && document.readyState === "complete"`);
  // As if the first-use choice had been made and the tips been read.
  await browser.run(
    `localStorage.setItem("easy-ente:strategy", '"largest"'); localStorage.setItem("easy-ente:tips", '{"off":true}')`,
  );
  await browser.open(`${url}?ready`);
  await browser.waitFor(
    `location.search === "?ready" && !document.getElementById("home").classList.contains("hidden")`,
  );

  const onScreen = `[...document.images].filter((i) => i.checkVisibility() && i.getBoundingClientRect().top < innerHeight)`;
  for (const name of names) {
    const { hash, ready, prepare, settle = 300 } = SHOTS[name];
    await browser.run(`location.hash = "${hash}"`);
    await browser.waitFor(`${JSON.stringify(ready)}.split(", ").every((part) => document.querySelector(part))`);
    if (prepare) await browser.run(`(${prepare})()`);
    await browser.waitFor(`${onScreen}.every((i) => i.complete)`);
    await pause(settle);
    await browser.screenshot(path.join(OUT, `${name}.jpg`));
    console.log(`docs/screenshots/${name}.jpg`);
  }
} finally {
  await browser?.close();
  proxy?.close();
  proxy?.closeAllConnections();
  demo?.kill();
  fs.rmSync(temp, { recursive: true, force: true });
}
