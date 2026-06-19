// ── Shorts Guardian — Dashboard v1.3 ─────────────────────────────────────────

const KEYS = { LOGS: "sg_logs", SETTINGS: "sg_settings" };

const DEFAULT_SETTINGS = {
  pinHash: null, pinSalt: null, enabled: true,
  retentionDays: 30, captureIntervalSec: 12, sensitivity: 0.5,
  blockedCategories: ["weapons", "alcohol_tobacco", "self_harm", "violence", "substances", "sexual_content", "romance", "bullying"],
  maxLogs: 4000,
  saveSnapshots: true,
  saveSnapshotsAllShorts: false,
  audioScanEnabled: true,
  audioClipSeconds: 6,
};

const CATEGORIES = [
  { id: "weapons",           label: "Weapons" },
  { id: "alcohol_tobacco",   label: "Alcohol / tobacco" },
  { id: "self_harm",         label: "Self-harm language" },
  { id: "violence",          label: "Violent language" },
  { id: "substances",        label: "Substances" },
  { id: "sexual_content",    label: "Sexual content" },
  { id: "romance",           label: "Kissing / romance" },
  { id: "bullying",          label: "Bullying / harassment" },
  { id: "vehicles_speed",    label: "Vehicles & speed" },
  { id: "animals",           label: "Animals" },
  { id: "food",              label: "Food" },
  { id: "sports",            label: "Sports" },
  { id: "music_instruments", label: "Music & instruments" },
  { id: "electronics",       label: "Electronics" },
  { id: "nature_outdoors",   label: "Nature & outdoors" },
  { id: "people_fashion",    label: "People & fashion" },
  { id: "other",             label: "Other / unclassified" },
];

const FLAG_NAMES = {
  self_harm:      "Self-harm",
  violence:       "Violence",
  substances:     "Substances",
  sexual_content: "Sexual",
  romance:        "Kissing/romance",
  bullying:       "Bullying",
};

const CONCERN_IDS = new Set([
  "weapons", "alcohol_tobacco", "self_harm", "violence", "substances", "sexual_content", "romance", "bullying",
]);

// ── Storage helpers ───────────────────────────────────────────────────────────
function getStorage(keys) {
  return new Promise(r => chrome.storage.local.get(keys, r));
}
function setStorage(obj) {
  return new Promise(r => chrome.storage.local.set(obj, r));
}
async function getLogs()     { const d = await getStorage(KEYS.LOGS);     return d[KEYS.LOGS]     || []; }
async function getSettings() { const d = await getStorage(KEYS.SETTINGS); return { ...DEFAULT_SETTINGS, ...(d[KEYS.SETTINGS] || {}) }; }

// ── SHA-256 helper ────────────────────────────────────────────────────────────
async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

// ── PIN gate ──────────────────────────────────────────────────────────────────
let pinBuffer   = "";
let creatingPin = false;
let firstEntry  = "";

async function initPinGate() {
  const settings = await getSettings();
  const numpad = document.getElementById("numpad");
  const digits = [1, 2, 3, 4, 5, 6, 7, 8, 9, "", 0, "⌫"];

  digits.forEach(d => {
    const btn = document.createElement("button");
    btn.textContent = d === "" ? "" : String(d);
    btn.disabled    = d === "";
    if (d === "⌫") btn.classList.add("backspace");
    btn.addEventListener("click", () => handleNumpad(String(d)));
    numpad.appendChild(btn);
  });

  if (!settings.pinHash) {
    creatingPin = true;
    document.getElementById("pinPrompt").textContent = "Create a 4-digit parent PIN";
    document.getElementById("createNote").style.display = "block";
  } else {
    document.getElementById("pinForgotBtn").style.display = "block";
  }
}

function updateDots(n) {
  for (let i = 0; i < 4; i++) {
    document.getElementById("d" + i).className = "pin-dot" + (i < n ? " filled" : "");
  }
}

function showPinError(msg) {
  const el = document.getElementById("pinError");
  el.textContent = msg;
  setTimeout(() => { el.textContent = ""; }, 1800);
}

async function handleNumpad(val) {
  if (val === "⌫") {
    pinBuffer = pinBuffer.slice(0, -1);
    updateDots(pinBuffer.length);
    return;
  }
  if (pinBuffer.length >= 4) return;

  pinBuffer += val;
  updateDots(pinBuffer.length);
  if (pinBuffer.length < 4) return;

  const settings = await getSettings();

  if (creatingPin) {
    if (!firstEntry) {
      firstEntry = pinBuffer;
      pinBuffer  = "";
      updateDots(0);
      document.getElementById("pinPrompt").textContent = "Confirm your PIN";
      return;
    }
    if (pinBuffer !== firstEntry) {
      showPinError("PINs don't match — try again");
      pinBuffer  = "";
      firstEntry = "";
      updateDots(0);
      document.getElementById("pinPrompt").textContent = "Create a 4-digit parent PIN";
      return;
    }
    const salt = crypto.randomUUID();
    const hash = await sha256(pinBuffer + salt);
    await setStorage({ [KEYS.SETTINGS]: { ...settings, pinHash: hash, pinSalt: salt } });
    unlock();
    return;
  }

  const hash = await sha256(pinBuffer + settings.pinSalt);
  if (hash === settings.pinHash) {
    unlock();
    return;
  }

  showPinError("Incorrect PIN");
  pinBuffer = "";
  updateDots(0);
}

function unlock() {
  document.getElementById("pinGate").style.display = "none";
  document.getElementById("app").style.display = "block";
  loadDashboard();
}

async function resetPin() {
  if (!confirm("Reset PIN and delete all logs? This can't be undone.")) return;
  const settings = await getSettings();
  await setStorage({
    [KEYS.SETTINGS]: { ...settings, pinHash: null, pinSalt: null },
    [KEYS.LOGS]: [],
  });
  location.reload();
}

// ── Dashboard ─────────────────────────────────────────────────────────────────
let allLogs  = [];
let settings = {};
let page     = 0;
const PAGE_SIZE = 25;

async function loadDashboard() {
  [allLogs, settings] = await Promise.all([getLogs(), getSettings()]);
  renderStats();
  renderCategoryBars();
  renderDonut();
  renderTimeline();
  renderTable();
  renderSettings();
  setupTopbarToggle();
  renderVisionStatus();
}

function dayStart(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function todayStart() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// ── KPI cards ─────────────────────────────────────────────────────────────────
function renderStats() {
  const today      = todayStart();
  const todayLogs  = allLogs.filter(l => l.ts >= today);
  const flagged    = todayLogs.filter(l => l.flagged).length;
  const days       = new Set(allLogs.map(l => dayStart(l.ts))).size;

  document.getElementById("kpiToday").textContent   = todayLogs.length;
  document.getElementById("kpiFlagged").textContent = flagged;
  document.getElementById("kpiFlagRate").textContent =
    todayLogs.length
      ? `${Math.round(flagged / todayLogs.length * 100)}% of today's Shorts`
      : "";
  document.getElementById("kpiTotal").textContent = allLogs.length;
  document.getElementById("kpiDays").textContent  = days;
}

// ── Category bar chart ────────────────────────────────────────────────────────
function renderCategoryBars() {
  const counts = {};
  allLogs.forEach(l => { counts[l.category] = (counts[l.category] || 0) + 1; });

  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const max = sorted[0]?.[1] || 1;

  const container = document.getElementById("categoryBars");
  container.innerHTML = sorted.map(([id, n]) => {
    const cat  = CATEGORIES.find(c => c.id === id) || { label: id };
    const pct  = Math.round(n / max * 100);
    const cls  = CONCERN_IDS.has(id) ? "concern" : "";
    return `<div class="bar-row">
      <span class="bar-label" title="${cat.label}">${cat.label}</span>
      <div class="bar-track"><div class="bar-fill ${cls}" style="width:${pct}%"></div></div>
      <span class="bar-count">${n}</span>
    </div>`;
  }).join("") || '<div style="color:var(--muted);font-size:12px;padding:8px 0">No data yet</div>';
}

// ── Donut chart ───────────────────────────────────────────────────────────────
function renderDonut() {
  const flagged = allLogs.filter(l => l.flagged).length;
  const safe    = allLogs.length - flagged;
  const canvas  = document.getElementById("donut");
  const ctx     = canvas.getContext("2d");
  const [cx, cy, r, ri] = [78, 78, 60, 42];

  ctx.clearRect(0, 0, 156, 156);

  const slices = [
    { val: flagged,               color: "#c8643c", label: "Flagged" },
    { val: safe,                  color: "#2f6f62", label: "Safe" },
    { val: allLogs.length ? 0 : 1, color: "#e0e6e3", label: "No data" },
  ].filter(s => s.val > 0);

  const total = slices.reduce((s, x) => s + x.val, 0);
  let angle   = -Math.PI / 2;

  slices.forEach(s => {
    const sweep = (s.val / total) * 2 * Math.PI;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, r, angle, angle + sweep);
    ctx.closePath();
    ctx.fillStyle = s.color;
    ctx.fill();
    angle += sweep;
  });

  // Donut hole
  ctx.beginPath();
  ctx.arc(cx, cy, ri, 0, 2 * Math.PI);
  ctx.fillStyle = "#fff";
  ctx.fill();

  // Center label
  ctx.fillStyle     = "#1b2b24";
  ctx.font          = "bold 20px 'Segoe UI', system-ui";
  ctx.textAlign     = "center";
  ctx.textBaseline  = "middle";
  ctx.fillText(allLogs.length, cx, cy - 7);
  ctx.font      = "11px 'Segoe UI', system-ui";
  ctx.fillStyle = "#5a7068";
  ctx.fillText("total", cx, cy + 11);

  document.getElementById("donutLegend").innerHTML =
    slices
      .filter(s => s.label !== "No data")
      .map(s =>
        `<div class="legend-row">
          <span class="legend-dot" style="background:${s.color}"></span>
          ${s.label}: <strong>${s.val}</strong>
        </div>`
      ).join("");
}

// ── 30-day timeline ───────────────────────────────────────────────────────────
function renderTimeline() {
  const container = document.getElementById("dayBars");
  const days      = 30;
  const buckets   = {};

  for (let i = 0; i < days; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    d.setHours(0, 0, 0, 0);
    buckets[d.getTime()] = { total: 0, flagged: 0 };
  }

  allLogs.forEach(l => {
    const key = dayStart(l.ts);
    if (buckets[key]) {
      buckets[key].total++;
      if (l.flagged) buckets[key].flagged++;
    }
  });

  const keys     = Object.keys(buckets).map(Number).sort((a, b) => a - b);
  const maxTotal = Math.max(...keys.map(k => buckets[k].total), 1);

  container.innerHTML = keys.map(k => {
    const b       = buckets[k];
    const d       = new Date(k);
    const label   = `${d.getMonth() + 1}/${d.getDate()}`;
    const totalH  = Math.round(b.total   / maxTotal * 60);
    const flagH   = Math.round(b.flagged / maxTotal * 60);
    const safeH   = totalH - flagH;

    return `<div class="day-bar-wrap" title="${label}: ${b.total} seen, ${b.flagged} flagged">
      ${flagH > 0 ? `<div class="day-bar-seg" style="background:var(--amber);height:${flagH}px"></div>` : ""}
      ${safeH > 0 ? `<div class="day-bar-seg" style="background:var(--teal);height:${safeH}px"></div>` : ""}
      ${totalH === 0 ? `<div class="day-bar-seg" style="background:var(--border);height:2px"></div>` : ""}
      <div class="day-bar-date">${label}</div>
    </div>`;
  }).join("");
}

// ── Log table ─────────────────────────────────────────────────────────────────
function getFilteredLogs() {
  const q        = (document.getElementById("logSearch")?.value || "").toLowerCase();
  const filter   = document.getElementById("logFilter")?.value  || "all";
  const daysBack = parseInt(document.getElementById("dateFilter")?.value || "30", 10);
  const cutoff   = daysBack > 0 ? Date.now() - daysBack * 86_400_000 : 0;

  return allLogs.filter(l => {
    if (l.ts < cutoff) return false;
    if (filter === "flagged" && !l.flagged) return false;
    if (filter === "safe"    &&  l.flagged) return false;
    if (q && !((l.title   || "").toLowerCase().includes(q) ||
               (l.channel || "").toLowerCase().includes(q))) return false;
    return true;
  }).slice().reverse();
}

function renderTable() {
  const filtered   = getFilteredLogs();
  const body       = document.getElementById("logBody");
  const emptyState = document.getElementById("emptyState");
  const start      = page * PAGE_SIZE;
  const slice      = filtered.slice(start, start + PAGE_SIZE);

  if (filtered.length === 0) {
    body.innerHTML           = "";
    emptyState.style.display = "block";
  } else {
    emptyState.style.display = "none";
    body.innerHTML = slice.map(l => {
      const d       = new Date(l.ts);
      const time    = `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
      const cat     = CATEGORIES.find(c => c.id === l.category) || { label: l.category || "—" };
      const flags   = [...(l.textFlags || []), ...(l.audioFlags || [])]
        .filter((f, i, arr) => arr.indexOf(f) === i) // dedupe categories flagged by both title and audio
        .map(f => `<span class="pill concern">${FLAG_NAMES[f] || f}</span>`)
        .join("");

      const catCls  = CONCERN_IDS.has(l.category) ? "concern" : "";

      const snapCell = l.snapshot
        ? `<img class="snap-thumb" src="${l.snapshot}" alt="Snapshot of ${l.title || 'short'}" data-full="${l.snapshot}" />`
        : `<div class="snap-placeholder">—</div>`;

      // ── Which checks ran ──
      // checksRun is only present on entries logged after this feature shipped;
      // older entries fall back to inferring from visionMode/textFlags so the
      // table doesn't show misleading "didn't run" badges for past data.
      const checks = l.checksRun || { title: true, image: l.visionMode && l.visionMode !== "none", audio: false };
      const imgModeLabel = l.visionMode === "claude" ? "Claude Vision" : l.visionMode === "on_device" ? "on-device" : "didn't run";
      const audModeLabel = l.audioMode === "on_device" ? "on-device Whisper" : l.audioMode === "unavailable" ? "attempted, unavailable" : "didn't run";

      const checkBadges = `
        <span class="scan-badge ${checks.title ? "ran" : ""}" title="Title/channel keyword scan: ran">T</span>
        <span class="scan-badge ${checks.image ? "ran" : ""}" title="Image analysis: ${imgModeLabel}">I</span>
        <span class="scan-badge ${checks.audio ? "ran" : ""}" title="Audio analysis: ${audModeLabel}${l.transcript ? ' — "' + l.transcript.slice(0, 120) + (l.transcript.length > 120 ? '…' : '') + '"' : ''}">A</span>`;

      return `<tr class="${l.flagged ? "flagged-row" : ""}">
        <td class="snap-cell">${snapCell}</td>
        <td style="white-space:nowrap;font-size:11px;color:var(--muted)">${time}</td>
        <td class="title-cell">
          <a class="log-link" href="${l.url}" target="_blank" rel="noopener">${l.title || "(no title)"}</a>
          <div class="channel-text">${l.channel || ""}</div>
        </td>
        <td><span class="pill ${catCls}">${cat.label}</span></td>
        <td>${flags || "—"}</td>
        <td class="checks-cell">${checkBadges}</td>
        <td>
          <span class="flag-badge ${l.flagged ? "flag" : "ok"}">
            ${l.flagged ? "⚑ Flagged" : "✓ Safe"}
          </span>
        </td>
      </tr>`;
    }).join("");
  }

  // Pagination
  const totalPages = Math.ceil(filtered.length / PAGE_SIZE);
  const pg         = document.getElementById("pagination");

  if (totalPages <= 1) { pg.innerHTML = ""; return; }

  const btns = [];
  btns.push(`<button class="pg-btn" data-page="${page - 1}" ${page === 0 ? "disabled" : ""}>‹</button>`);

  for (let i = 0; i < totalPages; i++) {
    if (totalPages > 7 && Math.abs(i - page) > 2 && i !== 0 && i !== totalPages - 1) {
      if (i === 1 || i === totalPages - 2) btns.push(`<button class="pg-btn" disabled>…</button>`);
      continue;
    }
    btns.push(`<button class="pg-btn ${i === page ? "active" : ""}" data-page="${i}">${i + 1}</button>`);
  }

  btns.push(`<button class="pg-btn" data-page="${page + 1}" ${page === totalPages - 1 ? "disabled" : ""}>›</button>`);
  pg.innerHTML = btns.join("");
}

// ── Settings panel ────────────────────────────────────────────────────────────
function renderSettings() {
  document.getElementById("retentionDays").value  = settings.retentionDays;
  document.getElementById("captureInterval").value = settings.captureIntervalSec;

  const sens = document.getElementById("sensitivity");
  sens.value = settings.sensitivity;
  updateSensLabel(settings.sensitivity);
  sens.addEventListener("input", () => updateSensLabel(sens.value));

  const container = document.getElementById("categoryChecks");
  container.innerHTML = CATEGORIES.slice(0, 9).map(c =>
    `<label class="check-item">
      <input type="checkbox" value="${c.id}" ${settings.blockedCategories.includes(c.id) ? "checked" : ""} />
      ${c.label}
    </label>`
  ).join("");

  document.getElementById("saveSnapshots").checked          = settings.saveSnapshots !== false;
  document.getElementById("saveSnapshotsAllShorts").checked = !!settings.saveSnapshotsAllShorts;

  document.getElementById("audioScanEnabled").checked = settings.audioScanEnabled !== false;
  document.getElementById("audioClipSeconds").value   = settings.audioClipSeconds || 6;
}

function updateSensLabel(v) {
  const val = parseFloat(v);

  let label, hint;

  if (val <= 0.3) {
    label = "Low";
    hint  = "Only flags the most explicit content — visible guns, direct self-harm language, hard drug references. Misses subtle or indirect content.";
  } else if (val <= 0.6) {
    label = "Medium";
    hint  = "Flags clearly concerning content and moderately suspicious terms — e.g. \"gun\", \"knife\", \"fight\", \"vape\", alcohol featured prominently. Good default for most families.";
  } else {
    label = "High";
    hint  = "Flags broadly — any weapon (even toy guns), background alcohol, rough-housing, indirect references. Expect more false positives but fewer missed videos.";
  }

  document.getElementById("sensVal").textContent  = label;
  const hintEl = document.getElementById("sensHint");
  if (hintEl) hintEl.textContent = hint;
}

function showFeedback(id, text, isError = false) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent  = text;
  el.className    = "feedback" + (isError ? " err" : "");
  setTimeout(() => { el.textContent = ""; }, 2500);
}

async function saveSettings() {
  const blocked = [...document.querySelectorAll("#categoryChecks input:checked")].map(el => el.value);
  const updated = {
    ...settings,
    retentionDays:     parseInt(document.getElementById("retentionDays").value,  10) || 30,
    captureIntervalSec: parseInt(document.getElementById("captureInterval").value, 10) || 12,
    sensitivity:        parseFloat(document.getElementById("sensitivity").value),
    blockedCategories:  blocked,
    saveSnapshots:          document.getElementById("saveSnapshots").checked,
    saveSnapshotsAllShorts: document.getElementById("saveSnapshotsAllShorts").checked,
    audioScanEnabled:       document.getElementById("audioScanEnabled").checked,
    audioClipSeconds:       parseInt(document.getElementById("audioClipSeconds").value, 10) || 6,
  };
  await setStorage({ [KEYS.SETTINGS]: updated });
  settings = updated;
  showFeedback("settingsMsg", "Saved ✓");
}

function setupTopbarToggle() {
  const toggle = document.getElementById("masterToggle");
  const label  = document.getElementById("monitorLabel");
  const dot    = document.getElementById("monitorDot");

  const update = (on) => {
    toggle.checked   = on;
    label.textContent = on ? "Monitoring on" : "Monitoring off";
    dot.className    = on ? "monitor-dot" : "monitor-dot off";
  };

  update(settings.enabled !== false);

  toggle.addEventListener("change", async () => {
    update(toggle.checked);
    await setStorage({ [KEYS.SETTINGS]: { ...settings, enabled: toggle.checked } });
    settings.enabled = toggle.checked;
  });
}

async function saveApiKey() {
  const key     = document.getElementById("apiKeyInput").value.trim();
  const updated = { ...settings, anthropicApiKey: key };
  await setStorage({ [KEYS.SETTINGS]: updated });
  settings = updated;
  renderVisionStatus();
  showFeedback("apiKeyMsg", key ? "API key saved ✓" : "API key cleared");
}

function renderVisionStatus() {
  const el  = document.getElementById("visionStatus");
  const inp = document.getElementById("apiKeyInput");
  if (!el) return;
  if (settings.anthropicApiKey) {
    el.textContent = "✓ Vision AI active (Claude Haiku)";
    el.className   = "status-line ok";
    inp.placeholder = "sk-ant-… (key saved)";
  } else {
    el.textContent = "On-device AI active (MobileNet + DistilBERT) — add a key for Claude Vision";
    el.className   = "status-line";
  }
}

async function changePin() {
  const oldVal  = document.getElementById("oldPin").value;
  const newVal  = document.getElementById("newPin").value;
  const confirm = document.getElementById("confirmPin").value;

  if (newVal.length !== 4 || !/^\d{4}$/.test(newVal)) {
    showFeedback("pinChangeMsg", "PIN must be exactly 4 digits", true);
    return;
  }
  if (newVal !== confirm) {
    showFeedback("pinChangeMsg", "New PINs don't match", true);
    return;
  }

  const oldHash = await sha256(oldVal + settings.pinSalt);
  if (oldHash !== settings.pinHash) {
    showFeedback("pinChangeMsg", "Current PIN is incorrect", true);
    return;
  }

  const salt = crypto.randomUUID();
  const hash = await sha256(newVal + salt);
  await setStorage({ [KEYS.SETTINGS]: { ...settings, pinHash: hash, pinSalt: salt } });
  settings = { ...settings, pinHash: hash, pinSalt: salt };

  ["oldPin", "newPin", "confirmPin"].forEach(id => {
    document.getElementById(id).value = "";
  });

  showFeedback("pinChangeMsg", "PIN updated ✓");
}

function exportCSV() {
  const headers = ["Timestamp", "VideoID", "Title", "Channel", "Category", "Flagged", "TextFlags", "ImageLabel", "URL"];
  const rows = allLogs.map(l => [
    new Date(l.ts).toISOString(),
    l.videoId || "",
    (l.title   || "").replace(/,/g, ";"),
    (l.channel || "").replace(/,/g, ";"),
    l.category || "",
    l.flagged ? "YES" : "NO",
    (l.textFlags || []).join("|"),
    l.imageLabel || "",
    l.url || "",
  ]);
  const csv = [headers, ...rows].map(r => r.join(",")).join("\n");
  const a   = document.createElement("a");
  a.href    = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = `shorts_guardian_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
}

async function confirmClear() {
  if (!confirm("Delete all activity logs? This can't be undone.")) return;
  await setStorage({ [KEYS.LOGS]: [] });
  allLogs = [];
  renderStats();
  renderCategoryBars();
  renderDonut();
  renderTimeline();
  renderTable();
}

// ── Event wiring ──────────────────────────────────────────────────────────────
initPinGate();

document.addEventListener("DOMContentLoaded", () => {
  // Topbar
  document.getElementById("btnExport")?.addEventListener("click", exportCSV);
  document.getElementById("btnClear") ?.addEventListener("click", confirmClear);

  // Settings
  document.getElementById("btnSavePrefs") ?.addEventListener("click", saveSettings);
  document.getElementById("btnSaveCats")  ?.addEventListener("click", saveSettings);
  document.getElementById("btnChangePin") ?.addEventListener("click", changePin);
  document.getElementById("btnSaveApiKey")?.addEventListener("click", saveApiKey);

  // PIN gate
  document.getElementById("pinForgotBtn")?.addEventListener("click", resetPin);
});

// Log filters
document.addEventListener("change", e => {
  if (["logFilter", "dateFilter"].includes(e.target.id)) {
    page = 0;
    renderTable();
  }
});
document.addEventListener("input", e => {
  if (e.target.id === "logSearch") {
    page = 0;
    renderTable();
  }
});

// Pagination (event delegation — buttons are created dynamically)
document.addEventListener("click", e => {
  const btn = e.target.closest(".pg-btn[data-page]");
  if (btn && !btn.disabled) {
    page = parseInt(btn.dataset.page, 10);
    renderTable();
  }
});

// Snapshot lightbox (event delegation — thumbnails are created dynamically)
document.addEventListener("click", e => {
  const thumb = e.target.closest(".snap-thumb");
  if (thumb) {
    document.getElementById("snapLightboxImg").src = thumb.dataset.full;
    document.getElementById("snapLightbox").classList.add("open");
    return;
  }
  if (e.target.id === "snapLightbox") {
    document.getElementById("snapLightbox").classList.remove("open");
  }
});
document.addEventListener("keydown", e => {
  if (e.key === "Escape") {
    document.getElementById("snapLightbox")?.classList.remove("open");
  }
});