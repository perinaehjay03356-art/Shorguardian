(async () => {
  const KEYS = { LOGS: "sg_logs", SETTINGS: "sg_settings" };

  const { sg_logs: logs = [], sg_settings: settings = {} } =
    await chrome.storage.local.get([KEYS.LOGS, KEYS.SETTINGS]);

  // ── Monitoring toggle ──
  const enabledToggle = document.getElementById("enabledToggle");
  const dot           = document.getElementById("dot");
  const monitorText   = document.getElementById("monitorText");

  const setEnabled = (val) => {
    enabledToggle.checked = val;
    dot.className = val ? "status-dot" : "status-dot off";
    monitorText.textContent = val ? "Monitoring on" : "Monitoring off";
  };

  setEnabled(settings.enabled !== false);

  enabledToggle.addEventListener("change", async () => {
    const val = enabledToggle.checked;
    setEnabled(val);
    const s = (await chrome.storage.local.get(KEYS.SETTINGS))[KEYS.SETTINGS] || {};
    await chrome.storage.local.set({ [KEYS.SETTINGS]: { ...s, enabled: val } });
  });

  // ── Stats ──
  const sod = new Date();
  sod.setHours(0, 0, 0, 0);
  const todayLogs   = logs.filter(l => l.ts >= sod.getTime());
  const flagged     = todayLogs.filter(l => l.flagged).length;
  const flagRate    = todayLogs.length ? Math.round(flagged / todayLogs.length * 100) : 0;

  document.getElementById("statTotal").textContent   = todayLogs.length;
  document.getElementById("statFlagged").textContent = flagged;

  // Show a flag-rate alert row when >20% of today's Shorts were flagged
  if (flagged > 0 && flagRate >= 20) {
    const alertRow  = document.getElementById("flagAlert");
    const alertText = document.getElementById("flagAlertText");
    alertRow.classList.add("visible");
    alertText.textContent = `${flagRate}% flag rate today — review in dashboard`;
  }

  // ── Open dashboard ──
  document.getElementById("openDash").addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
    window.close();
  });
})();
