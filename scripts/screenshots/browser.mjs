// Drives a headless Chromium browser (Chrome, Brave, Edge …) over its debugging protocol; needs no packages.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CANDIDATES = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export async function openBrowser({ width, height, scale }) {
  const binary = CANDIDATES.find((file) => file && fs.existsSync(file));
  if (!binary) throw new Error("No Chrome, Chromium, Brave or Edge found. Set CHROME to the browser's program file.");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "easy-ente-screenshots-")); // never the user's own profile
  const flags = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--hide-scrollbars",
  ];
  const child = spawn(binary, [...flags, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const close = async () => {
    child.kill();
    await exited;
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };

  try {
    const port = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => reject(new Error("The browser quit right away.")));
      child.stderr.on("data", (text) => {
        const match = /ws:\/\/127\.0\.0\.1:(\d+)/.exec(text);
        if (match) resolve(match[1]);
      });
    });
    const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
    const socket = new WebSocket(tab.webSocketDebuggerUrl);
    const waiting = new Map();
    socket.addEventListener("message", (e) => {
      const message = JSON.parse(e.data);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    });
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve);
      socket.addEventListener("error", reject);
    });
    let lastID = 0;
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++lastID;
        waiting.set(id, ({ result, error }) =>
          error ? reject(new Error(`${method}: ${error.message}`)) : resolve(result),
        );
        socket.send(JSON.stringify({ id, method, params }));
      });

    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    // Runs an expression in the page and returns its value.
    const run = async (expression) => {
      const { result, exceptionDetails } = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    return {
      close,
      run,
      open: (url) => send("Page.navigate", { url }),
      async waitFor(expression, seconds = 20) {
        for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
          if (await run(expression).catch(() => false)) return; // the page may just be loading
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error(`Waited ${seconds} s in vain for: ${expression}`);
      },
      async screenshot(file) {
        const { data } = await send("Page.captureScreenshot", { format: "jpeg", quality: 86 });
        fs.writeFileSync(file, Buffer.from(data, "base64"));
      },
    };
  } catch (err) {
    await close();
    throw err;
  }
}
