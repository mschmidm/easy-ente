// Entry point: login, library sync, navigation between the views.
import "./styles/app.css";
import "./styles/faces.css";
import "./styles/map.css";
import { $, api } from "./core.js";
import { show, appScreen, currentView, onNavigate } from "./nav.js";
import { groups, compute, resetGroups } from "./similar.js";
import "./faces.js";
import "./map.js";

// ---------- Login ----------
let loginStep = null;

function handleStep(res) {
  loginStep = res.step;
  $("loginForm").classList.toggle("hidden", res.step !== undefined && res.step !== "start");
  $("codeForm").classList.toggle("hidden", !(res.step === "totp" || res.step === "email_otp"));
  $("passkeyBox").classList.toggle("hidden", res.step !== "passkey");
  if (res.step === "totp") {
    $("codeTitle").textContent = "Two-factor code";
    $("codeHint").textContent = "Code from your authenticator app.";
  } else if (res.step === "email_otp") {
    $("codeTitle").textContent = "Code from email";
    $("codeHint").textContent = "Ente has emailed you a code.";
  } else if (res.step === "passkey") {
    $("passkeyLink").href = res.passkeyURL;
  } else if (res.step === "done") {
    poll();
  }
  if (res.step === "totp" || res.step === "email_otp") { $("code").value = ""; $("code").focus(); }
}

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginErr").textContent = ""; $("loginBtn").disabled = true; $("loginBtn").textContent = "Logging in …";
  try {
    handleStep(await api("/api/login", { email: $("email").value, password: $("password").value }));
    $("password").value = "";
  } catch (err) { $("loginErr").textContent = err.message; }
  $("loginBtn").disabled = false; $("loginBtn").textContent = "Log in";
});

$("codeForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("codeErr").textContent = "";
  try {
    const path = loginStep === "totp" ? "/api/login/totp" : "/api/login/email-otp";
    handleStep(await api(path, { code: $("code").value }));
  } catch (err) { $("codeErr").textContent = err.message; }
});

$("passkeyBtn").addEventListener("click", async () => {
  $("passkeyErr").textContent = "";
  try { handleStep(await api("/api/login/passkey", {})); }
  catch (err) { $("passkeyErr").textContent = "Not confirmed yet: " + err.message; }
});

// ---------- Sync ----------
let pollTimer = null;
let refreshPending = false;
async function poll() {
  clearTimeout(pollTimer);
  let st;
  try { st = await api("/api/status"); } catch (err) { pollTimer = setTimeout(poll, 2000); return; }
  if (!st.loggedIn) { show("login"); $("who").textContent = st.endpoint; return; }
  $("who").textContent = st.email;
  $("logoutBtn").classList.remove("hidden");
  $("refreshBtn").classList.remove("hidden");
  $("refreshBtn").disabled = st.syncing;
  $("refreshBtn").textContent = st.syncing ? "Refreshing …" : "Refresh now";
  const p = st.progress;
  if (p.phase === "ready") {
    $("bgStatus").textContent = p.message;
    // Similar images are only computed when that view is actually used.
    if (!groups && currentView === "main") { show("syncing"); $("syncMsg").textContent = p.message + " – computing similar images …"; await compute(); }
    else if (!groups && appScreen !== "main") show("main");
    else if (refreshPending && !st.syncing) {
      refreshPending = false;
      $("bgStatus").textContent = p.message + " – recomputing groups …";
      await compute();
      $("bgStatus").textContent = p.message;
    }
    pollTimer = setTimeout(poll, st.syncing || refreshPending ? 1000 : 15000);
    return;
  }
  show("syncing");
  $("syncErr").textContent = p.phase === "error" ? p.message : "";
  $("syncRetry").classList.toggle("hidden", p.phase !== "error");
  $("syncMsg").textContent = p.message || "Starting …";
  $("syncBar").style.width = p.total ? `${Math.round((p.done / p.total) * 100)}%` : "5%";
  if (p.phase !== "error") pollTimer = setTimeout(poll, 800);
}
$("syncRetry").addEventListener("click", async () => { await api("/api/sync", {}); poll(); });
$("refreshBtn").addEventListener("click", async () => {
  $("refreshBtn").disabled = true;
  refreshPending = true;
  try { await api("/api/sync", {}); } catch (err) { refreshPending = false; $("bgStatus").textContent = err.message; }
  setTimeout(poll, 300);
});
$("logoutBtn").addEventListener("click", async () => {
  await api("/api/logout", {});
  resetGroups(); refreshPending = false; $("bgStatus").textContent = "";
  $("logoutBtn").classList.add("hidden"); $("refreshBtn").classList.add("hidden");
  poll();
});

// Switching to "Similar images" computes the groups on first use.
onNavigate((view) => {
  if (view === "main" && !groups) { show("syncing"); $("syncMsg").textContent = "Computing similar images …"; compute(); }
  else show("main");
  window.scrollTo(0, 0);
});

poll();
