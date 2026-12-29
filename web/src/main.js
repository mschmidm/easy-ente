// Entry point: login, library sync, account menu.
import "@fontsource-variable/rethink-sans/wght.css";
import "./styles/app.css";
import "./styles/faces.css";
import "./styles/people.css";
import "./styles/similar.css";
import { $, api } from "./core.js";
import { appScreen, route, show } from "./nav.js";
import { startPolling } from "./library.js";
import { compute, resetGroups } from "./similar.js";
import { toast } from "./ui.js";
import "./faces.js";
import "./people.js";
import "./map.js";
import "./home.js";

// ---------- Login ----------
let loginStep = null;
let server = null; // the one in use, as shown in the form
const showServer = (name) => {
  server = name;
  $("server").value = name;
};
function handleStep(res) {
  loginStep = res.step;
  const code = res.step === "totp" || res.step === "email_otp";
  $("loginForm").classList.toggle("hidden", res.step !== undefined && res.step !== "start");
  $("codeForm").classList.toggle("hidden", !code);
  $("passkeyBox").classList.toggle("hidden", res.step !== "passkey");
  if (code) {
    $("codeHint").textContent =
      res.step === "totp" ? "Type the code from your authenticator app." : "Ente has just sent you a code by email.";
    $("code").value = "";
    $("code").focus();
  }
  if (res.step === "passkey") $("passkeyLink").href = res.passkeyURL;
  if (res.step === "done") poll();
}
// Runs a login step with the button disabled and errors shown right below the fields.
async function step(btn, errEl, fn) {
  const label = btn.textContent;
  errEl.textContent = "";
  btn.disabled = true;
  btn.textContent = "One moment …";
  try {
    handleStep(await fn());
  } catch (err) {
    errEl.textContent = err.message;
  }
  btn.disabled = false;
  btn.textContent = label;
}
$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  await step($("loginBtn"), $("loginErr"), async () => {
    const typed = $("server").value.trim();
    if (typed !== server) showServer((await api("/api/server", { server: typed })).server); // checked and remembered
    return api("/api/login", { email: $("email").value, password: $("password").value });
  });
  if (loginStep && loginStep !== "start") $("password").value = "";
});
$("codeForm").addEventListener("submit", (e) => {
  e.preventDefault();
  step($("codeBtn"), $("codeErr"), () =>
    api(loginStep === "totp" ? "/api/login/totp" : "/api/login/email-otp", { code: $("code").value }),
  );
});
$("passkeyBtn").addEventListener("click", () =>
  step($("passkeyBtn"), $("passkeyErr"), () => api("/api/login/passkey", {})),
);
for (const b of document.querySelectorAll("[data-restart]"))
  b.addEventListener("click", () => handleStep({ step: "start" }));

// ---------- Sync ----------
let pollTimer = null,
  checking = false;
async function poll() {
  clearTimeout(pollTimer);
  let st;
  try {
    st = await api("/api/status");
    $("offline").classList.add("hidden");
  } catch {
    $("offline").classList.remove("hidden");
    pollTimer = setTimeout(poll, 2000);
    return;
  }
  if (!st.loggedIn) {
    if (appScreen === "app" || appScreen === "syncing") {
      location.reload();
      return;
    } // logged out by the server: start clean
    if (appScreen !== "login") {
      showServer(st.server);
      show("login");
    }
    return;
  }
  $("who").textContent = st.email;
  $("accountBtn").firstElementChild.textContent = (st.email || "?")[0].toUpperCase();
  $("refreshBtn").disabled = st.syncing;
  const p = st.progress;
  if (p.phase === "ready") {
    $("bgStatus").textContent = st.syncing ? "Checking for new photos …" : "Up to date";
    if (appScreen !== "app") {
      show("app");
      startPolling();
    }
    if (checking && !st.syncing) {
      checking = false;
      toast("Your library is up to date");
      resetGroups();
      if (["home", "similar"].includes(route().view)) compute();
    }
    pollTimer = setTimeout(poll, st.syncing || checking ? 1000 : 15000);
    return;
  }
  if (appScreen !== "syncing") show("syncing");
  const failed = p.phase === "error";
  $("syncErr").textContent = failed ? p.message : "";
  $("syncRetry").classList.toggle("hidden", !failed);
  $("syncMsg").textContent = failed ? "" : p.message || "Starting …";
  $("syncBar").style.width = p.total ? `${Math.round((p.done / p.total) * 100)}%` : "4%";
  if (!failed) pollTimer = setTimeout(poll, 800);
}
$("syncRetry").addEventListener("click", async () => {
  try {
    await api("/api/sync", {});
  } catch (err) {
    $("syncErr").textContent = err.message;
    return;
  }
  poll();
});
$("refreshBtn").addEventListener("click", async () => {
  checking = true;
  toast("Checking for new photos …");
  try {
    await api("/api/sync", {});
  } catch (err) {
    checking = false;
    toast(err.message, { error: true });
  }
  setTimeout(poll, 300);
});
$("logoutBtn").addEventListener("click", async () => {
  try {
    await api("/api/logout", {});
  } catch (err) {
    toast(err.message, { error: true });
    return;
  }
  location.hash = "";
  location.reload(); // drops everything that was loaded
});

poll();
