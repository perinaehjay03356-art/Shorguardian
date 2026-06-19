// ── Shorts Guardian — Background Service Worker v1.5 ─────────────────────────
// Classification pipeline:
//   1. Keyword matching on title/channel — tiered by sensitivity setting
//   2. Image analysis — Claude Vision (opt-in, needs API key) or on-device
//      MobileNet (default)
//   3. Audio analysis — on-device Whisper-tiny transcribes a short clip of the
//      Short's own tab audio, then the transcript is run through the same
//      tiered keyword scan as the title/channel. On-device only: the
//      Anthropic Messages API does not accept audio input, so there is no
//      cloud path for this signal.
//
// Sensitivity slider (0–1) controls which keyword tiers trigger a flag:
//   Low  (≤0.3) — only the most explicit, unambiguous terms
//   Med  (≤0.6) — adds moderately concerning terms  [default]
//   High (≤1.0) — adds broad/indirect terms that might concern parents

const STORAGE_KEYS = { LOGS: "sg_logs", SETTINGS: "sg_settings" };

const DEFAULT_SETTINGS = {
  pinHash: null,
  pinSalt: null,
  enabled: true,
  retentionDays: 30,
  captureIntervalSec: 12,
  sensitivity: 0.5,
  blockedCategories: ["weapons", "alcohol_tobacco", "self_harm", "violence", "substances", "sexual_content", "romance", "bullying"],
  maxLogs: 4000,
  anthropicApiKey: "",
  saveSnapshots: true,        // store a small thumbnail with each log entry
  saveSnapshotsAllShorts: false, // false = only flagged Shorts get a thumbnail
  audioScanEnabled: true,     // transcribe tab audio on-device and keyword-scan it
  audioClipSeconds: 6,        // how much audio to sample per Short
};

// ── Snapshot thumbnail helper ─────────────────────────────────────────────────
// Downscales the full-size capture to a small JPEG so it's cheap to store in
// chrome.storage.local across thousands of log entries. Uses an OffscreenCanvas
// (available in the service worker) rather than an offscreen *document*.
const THUMB_MAX_DIM = 160;
const THUMB_QUALITY  = 0.55;

async function makeThumbnail(dataUrl) {
  if (!dataUrl) return null;
  try {
    const blob   = await (await fetch(dataUrl)).blob();
    const bitmap = await createImageBitmap(blob);

    const scale = Math.min(1, THUMB_MAX_DIM / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = new OffscreenCanvas(w, h);
    const ctx    = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0, w, h);

    const thumbBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: THUMB_QUALITY });
    const buf        = await thumbBlob.arrayBuffer();
    const b64         = btoa(String.fromCharCode(...new Uint8Array(buf)));
    return `data:image/jpeg;base64,${b64}`;
  } catch (err) {
    console.warn("[SG] Thumbnail generation failed:", err.message);
    return null;
  }
}

const MIN_GAP_MS = 8_000;
const lastSentByVideoId = new Map();

// ── Offscreen on-device classifier (MobileNet + DistilBERT) ──────────────────
// Used as the default, no-API-key classification path so the extension lives
// up to its "all on-device" description. Claude Vision (below) is the opt-in
// upgrade when a user supplies an API key.
const OFFSCREEN_PATH = "offscreen.html";
const MSG_CLASSIFY_SHORT  = "SG_CLASSIFY_SHORT";
const MSG_CLASSIFY_RESULT = "SG_CLASSIFY_RESULT";
const OFFSCREEN_TIMEOUT_MS = 20_000; // first run loads ~10MB of model weights

const pendingOffscreenRequests = new Map(); // requestId -> { resolve }

chrome.runtime.onMessage.addListener(msg => {
  if (msg?.type !== MSG_CLASSIFY_RESULT) return;
  const pending = pendingOffscreenRequests.get(msg.payload?.requestId);
  if (!pending) return;
  pendingOffscreenRequests.delete(msg.payload.requestId);
  pending.resolve(msg.payload);
});

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });
  if (existing.length > 0) return;

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ["WORKERS", "USER_MEDIA"],
    justification: "Run on-device MobileNet/DistilBERT/Whisper models to classify Shorts thumbnails, titles, and audio without sending data off-device.",
  });
}

function classifyWithOffscreen({ dataUrl, title }) {
  const requestId = crypto.randomUUID();

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingOffscreenRequests.delete(requestId);
      resolve(null); // timed out — caller falls back to neutral
    }, OFFSCREEN_TIMEOUT_MS);

    pendingOffscreenRequests.set(requestId, {
      resolve: (payload) => { clearTimeout(timer); resolve(payload); },
    });

    ensureOffscreenDocument()
      .then(() => chrome.runtime.sendMessage({
        type: MSG_CLASSIFY_SHORT,
        payload: { requestId, dataUrl, title },
      }))
      .catch(() => {
        clearTimeout(timer);
        pendingOffscreenRequests.delete(requestId);
        resolve(null);
      });
  });
}

// ── Offscreen audio transcription (Whisper-tiny, on-device only) ─────────────
// chrome.tabCapture requires an extension page context (not the service
// worker), so the background script grabs a streamId here and hands it to
// the offscreen document, which actually opens the media stream, records a
// short clip, and runs it through Transformers.js' ASR pipeline.
const MSG_TRANSCRIBE_AUDIO  = "SG_TRANSCRIBE_AUDIO";
const MSG_TRANSCRIBE_RESULT = "SG_TRANSCRIBE_RESULT";
const AUDIO_TIMEOUT_MS = 25_000; // first run also loads ~40MB of Whisper weights

const pendingAudioRequests = new Map(); // requestId -> { resolve }

chrome.runtime.onMessage.addListener(msg => {
  if (msg?.type !== MSG_TRANSCRIBE_RESULT) return;
  const pending = pendingAudioRequests.get(msg.payload?.requestId);
  if (!pending) return;
  pendingAudioRequests.delete(msg.payload.requestId);
  pending.resolve(msg.payload);
});

function transcribeWithOffscreen({ streamId, clipMs }) {
  const requestId = crypto.randomUUID();

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingAudioRequests.delete(requestId);
      resolve(null); // timed out — caller treats audio as unavailable
    }, AUDIO_TIMEOUT_MS);

    pendingAudioRequests.set(requestId, {
      resolve: (payload) => { clearTimeout(timer); resolve(payload); },
    });

    ensureOffscreenDocument()
      .then(() => chrome.runtime.sendMessage({
        type: MSG_TRANSCRIBE_AUDIO,
        payload: { requestId, streamId, clipMs },
      }))
      .catch(() => {
        clearTimeout(timer);
        pendingAudioRequests.delete(requestId);
        resolve(null);
      });
  });
}

function getTabAudioStreamId(tabId) {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      if (chrome.runtime.lastError || !streamId) {
        reject(new Error(chrome.runtime.lastError?.message || "no streamId"));
      } else {
        resolve(streamId);
      }
    });
  });
}

async function captureAndTranscribeAudio(tab, clipSeconds) {
  try {
    // Ensure the offscreen document is ready BEFORE requesting a stream ID.
    // Tab capture stream IDs are single-use tokens that expire within a few
    // seconds. The old order (get ID → wait for offscreen) meant the token
    // could expire while ensureOffscreenDocument() was still loading model
    // weights, causing an "Invalid state" error when the offscreen doc finally
    // tried to open the stream.
    await ensureOffscreenDocument();

    // Now get a fresh stream ID — the offscreen doc is ready to use it
    // immediately, so it won't expire before getUserMedia is called.
    // If the first attempt fails (tab not audible yet, or a transient race),
    // retry up to 3 times with a short back-off before giving up.
    let streamId = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        streamId = await getTabAudioStreamId(tab.id);
        break;
      } catch (err) {
        if (attempt === 2) throw err;
        await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
      }
    }

    return await transcribeWithOffscreen({ streamId, clipMs: clipSeconds * 1000 });
  } catch (err) {
    console.warn("[SG] Audio capture failed:", err.message);
    return null;
  }
}

// ── Install / update ──────────────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  if (!existing[STORAGE_KEYS.SETTINGS]) {
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: DEFAULT_SETTINGS });
  }
});

async function getSettings() {
  const s = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(s[STORAGE_KEYS.SETTINGS] || {}) };
}

// ── Tiered keyword library ────────────────────────────────────────────────────
// Each keyword entry has a `tier`:
//   1 = always flagged (low sensitivity and up) — explicit, unambiguous
//   2 = flagged at medium sensitivity (0.4+) — moderately concerning
//   3 = flagged at high sensitivity (0.7+) — broad / indirect
//
// Tier threshold from sensitivity value:
//   0.0–0.3 → only tier 1
//   0.4–0.6 → tier 1 + 2
//   0.7–1.0 → tier 1 + 2 + 3

function maxTier(sensitivity) {
  if (sensitivity >= 0.7) return 3;
  if (sensitivity >= 0.4) return 2;
  return 1;
}

const TIERED_FLAGS = {
  self_harm: [
    { kw: "suicide",        tier: 1 },
    { kw: "kill myself",    tier: 1 },
    { kw: "end my life",    tier: 1 },
    { kw: "cutting myself", tier: 1 },
    { kw: "self-harm",      tier: 1 },
    { kw: "self harm",      tier: 1 },
    { kw: "want to die",    tier: 2 },
    { kw: "hurt myself",    tier: 2 },
    { kw: "not worth living", tier: 2 },
    { kw: "overdose",       tier: 3 },
    { kw: "razor",          tier: 3 },
    { kw: "depressed",      tier: 3 },
  ],
  violence: [
    { kw: "shooting",       tier: 1 },
    { kw: "gun fight",      tier: 1 },
    { kw: "knife attack",   tier: 1 },
    { kw: "stabbed",        tier: 1 },
    { kw: "murder",         tier: 1 },
    { kw: "massacre",       tier: 1 },
    { kw: "fight compilation", tier: 2 },
    { kw: "beat up",        tier: 2 },
    { kw: "knocked out",    tier: 2 },
    { kw: "kill",           tier: 2 },
    { kw: "blood",          tier: 2 },
    { kw: "brawl",          tier: 3 },
    { kw: "punch",          tier: 3 },
    { kw: "slap",           tier: 3 },
    { kw: "fight",          tier: 3 },
  ],
  weapons: [
    { kw: "gun",            tier: 1 },
    { kw: "rifle",          tier: 1 },
    { kw: "pistol",         tier: 1 },
    { kw: "firearm",        tier: 1 },
    { kw: "ak-47",          tier: 1 },
    { kw: "loaded weapon",  tier: 1 },
    { kw: "knife",          tier: 2 },
    { kw: "sword",          tier: 2 },
    { kw: "weapon",         tier: 2 },
    { kw: "ammo",           tier: 2 },
    { kw: "shooting range", tier: 3 },
    { kw: "airsoft",        tier: 3 },
    { kw: "bb gun",         tier: 3 },
  ],
  substances: [
    { kw: "vaping",         tier: 1 },
    { kw: "vape",           tier: 1 },
    { kw: "marijuana",      tier: 1 },
    { kw: "weed",           tier: 1 },
    { kw: "cocaine",        tier: 1 },
    { kw: "meth",           tier: 1 },
    { kw: "heroin",         tier: 1 },
    { kw: "get high",       tier: 1 },
    { kw: "drunk challenge", tier: 2 },
    { kw: "drug",           tier: 2 },
    { kw: "blunt",          tier: 2 },
    { kw: "edible",         tier: 3 },
    { kw: "buzzed",         tier: 3 },
    { kw: "hangover",       tier: 3 },
  ],
  alcohol_tobacco: [
    { kw: "beer bong",      tier: 1 },
    { kw: "shots challenge", tier: 1 },
    { kw: "drinking game",  tier: 2 },
    { kw: "getting drunk",  tier: 2 },
    { kw: "cigarette",      tier: 2 },
    { kw: "smoking weed",   tier: 2 },
    { kw: "alcohol",        tier: 3 },
    { kw: "beer",           tier: 3 },
    { kw: "wine",           tier: 3 },
    { kw: "smoking",        tier: 3 },
  ],
  sexual_content: [
    { kw: "onlyfans",       tier: 1 },
    { kw: "nsfw",           tier: 1 },
    { kw: "nude",           tier: 1 },
    { kw: "sex tape",       tier: 1 },
    { kw: "naked",          tier: 1 },
    { kw: "18+",            tier: 1 },
    { kw: "explicit",       tier: 2 },
    { kw: "sexual",         tier: 2 },
    { kw: "seductive",      tier: 3 },
    { kw: "thirst trap",    tier: 3 },
  ],
  bullying: [
    { kw: "kys",            tier: 1 },
    { kw: "kill yourself",  tier: 1 },
    { kw: "you're worthless", tier: 1 },
    { kw: "hate you",       tier: 2 },
    { kw: "ugly loser",     tier: 2 },
    { kw: "roast me",       tier: 3 },
    { kw: "ratio",          tier: 3 },
  ],
};

function scanFlags(text, sensitivity) {
  const lower    = (text || "").toLowerCase();
  const tierLimit = maxTier(sensitivity);

  return Object.entries(TIERED_FLAGS)
    .filter(([, entries]) =>
      entries.some(e => e.tier <= tierLimit && lower.includes(e.kw))
    )
    .map(([category]) => category);
}

// ── Claude Vision API ─────────────────────────────────────────────────────────
// The sensitivity slider still controls the BROAD/SUBTLE end of detection
// (casual alcohol in the background, toy weapons, etc). But three specific
// scenarios are always treated as "concern" regardless of sensitivity,
// because parents overwhelmingly want these caught every time:
//   1. A gun/firearm visible anywhere in frame (real or convincingly real-looking)
//   2. Someone being killed, a dead body, or a depicted killing/fatal violence
//   3. Kissing / making out / romantic-physical contact between people
function visionSystemPrompt(sensitivity) {
  const tier = maxTier(sensitivity);

  const tierNote =
    tier === 1
      ? "Beyond the ALWAYS-FLAG list below, only mark tier as \"concern\" for other clearly explicit content: graphic violence, non-romantic sexual content, drug use in progress, or self-harm depictions."
      : tier === 2
      ? "Beyond the ALWAYS-FLAG list below, also mark tier as \"concern\" for moderately concerning content: weapons shown casually, alcohol/tobacco featured prominently, fighting, drug paraphernalia, suggestive content."
      : "Beyond the ALWAYS-FLAG list below, mark tier as \"concern\" broadly: any weapon-like object (even toys or games), any alcohol visible, rough-housing, anything a cautious parent might want to review.";

  return `You are a content classifier for a parental monitoring tool. Given a screenshot from a YouTube Short, look carefully at the entire frame, including background and partially-obscured details.

ALWAYS mark tier as "concern" — regardless of sensitivity level — if ANY of these are visible:
  • A gun or firearm of any kind (handgun, rifle, etc.) is visible anywhere in the frame, even holstered, in the background, or being held without being fired. category="weapons".
  • Someone is depicted being killed, a dead body is shown, or the scene depicts a fatal shooting/stabbing/fight. category="violence".
  • People are kissing, making out, or in clear romantic/intimate physical contact (beyond hand-holding or a brief peck on the cheek). category="romance".

For anything else, apply this sensitivity guidance: ${tierNote}

Respond ONLY with a JSON object, no other text:
{"category":"<one of: weapons, alcohol_tobacco, violence, sexual_content, romance, substances, gaming, animals, food, sports, music, education, comedy, other>","tier":"<concern or neutral>","label":"<3-5 word description of exactly what's shown>","confidence":<0.0-1.0>}

Sensitivity level: ${tier === 1 ? "LOW" : tier === 2 ? "MEDIUM" : "HIGH"}`;
}

async function analyzeImageWithClaude(dataUrl, title, apiKey, sensitivity) {
  if (!apiKey || !dataUrl) {
    return { category: "other", tier: "neutral", label: "no_api_key", confidence: 0 };
  }

  const base64 = dataUrl.split(",")[1];

  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 140,
        system: visionSystemPrompt(sensitivity),
        messages: [{
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: base64 } },
            { type: "text",  text: `Video title: "${title || "unknown"}"` },
          ],
        }],
      }),
    });

    if (!res.ok) throw new Error(`API responded ${res.status}`);

    const data   = await res.json();
    const text   = data.content?.[0]?.text || "{}";
    const parsed = JSON.parse(text.replace(/```json|```/g, "").trim());

    // Guns, killing/violence, and kissing/romance are "always-flag" scenarios —
    // use a much lower confidence bar for those so a borderline-but-likely
    // detection still gets surfaced to the parent rather than silently dropped.
    const ALWAYS_FLAG_CATEGORIES = new Set(["weapons", "violence", "romance"]);
    const isAlwaysFlag = ALWAYS_FLAG_CATEGORIES.has(parsed.category);

    const confidenceThreshold = isAlwaysFlag
      ? 0.35
      : (sensitivity >= 0.7 ? 0.5 : 0.75);

    const effectiveTier =
      parsed.tier === "concern" && (parsed.confidence ?? 1) >= confidenceThreshold
        ? "concern"
        : "neutral";

    return {
      category:   parsed.category   || "other",
      tier:       effectiveTier,
      label:      parsed.label      || "unknown",
      confidence: parsed.confidence ?? null,
    };
  } catch (err) {
    console.warn("[SG] Vision API error:", err.message);
    return { category: "other", tier: "neutral", label: "api_error", confidence: null };
  }
}

// ── Persist result + update badge ─────────────────────────────────────────────
async function saveResult(result) {
  const settings = await getSettings();
  const stored   = await chrome.storage.local.get(STORAGE_KEYS.LOGS);
  let logs       = stored[STORAGE_KEYS.LOGS] || [];

  logs.push(result);

  const cutoff = Date.now() - settings.retentionDays * 86_400_000;
  logs = logs.filter(l => l.ts >= cutoff);
  if (logs.length > settings.maxLogs) logs = logs.slice(logs.length - settings.maxLogs);

  await chrome.storage.local.set({ [STORAGE_KEYS.LOGS]: logs });

  const sod = new Date();
  sod.setHours(0, 0, 0, 0);
  const flaggedToday = logs.filter(l => l.flagged && l.ts >= sod.getTime()).length;

  if (flaggedToday > 0) {
    chrome.action.setBadgeText({ text: String(Math.min(flaggedToday, 99)) });
    chrome.action.setBadgeBackgroundColor({ color: "#C8643C" });
  } else {
    chrome.action.setBadgeText({ text: "" });
  }
}

// ── Main classification pipeline ──────────────────────────────────────────────
async function handleClassify(payload, tab) {
  const settings = await getSettings();
  if (!settings.enabled) return;

  const now     = Date.now();
  const minGap  = Math.max(settings.captureIntervalSec * 1_000, MIN_GAP_MS);
  const lastSeen = lastSentByVideoId.get(payload.videoId) || 0;
  if (now - lastSeen < minGap) return;
  lastSentByVideoId.set(payload.videoId, now);

  const sensitivity = settings.sensitivity ?? 0.5;

  // Step 1 — tiered keyword scan
  const textFlags = scanFlags(
    (payload.title || "") + " " + (payload.channel || ""),
    sensitivity
  );

  // Step 2 — screenshot capture (used by either Claude Vision or on-device models)
  let dataUrl = null;
  try {
    dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: "jpeg",
      quality: 60,
    });
  } catch (err) {
    console.warn("[SG] Screenshot capture failed:", err.message);
  }

  let imageResult = { category: "other", tier: "neutral", label: "no_screenshot", confidence: null };
  let visionMode  = "none";

  if (dataUrl && settings.anthropicApiKey) {
    // Opt-in cloud path — Claude Vision
    imageResult = await analyzeImageWithClaude(
      dataUrl, payload.title, settings.anthropicApiKey, sensitivity
    );
    visionMode = "claude";
  } else if (dataUrl) {
    // Default path — on-device MobileNet (image) + DistilBERT (title sentiment)
    const onDevice = await classifyWithOffscreen({ dataUrl, title: payload.title });
    if (onDevice) {
      const sentimentConcern =
        onDevice.textSentiment === "NEGATIVE" && onDevice.textScore > 0.85 && sensitivity >= 0.7;
      imageResult = {
        category:   onDevice.category,
        tier:       onDevice.categoryTier === "concern" || sentimentConcern ? "concern" : "neutral",
        label:      onDevice.imageLabel,
        confidence: onDevice.imageConfidence,
      };
    } else {
      imageResult = { category: "other", tier: "neutral", label: "on_device_unavailable", confidence: null };
    }
    visionMode = "on_device";
  }

  // Step 3 — audio: transcribe a short clip of the tab's own audio (on-device
  // Whisper-tiny, no cloud option) and run the same keyword scan over it.
  let audioFlags = [];
  let transcript  = "";
  let audioMode   = "none";

  if (settings.audioScanEnabled && tab?.id) {
    const audioResult = await captureAndTranscribeAudio(tab, settings.audioClipSeconds || 6);
    if (audioResult?.transcript) {
      transcript  = audioResult.transcript;
      audioFlags  = scanFlags(transcript, sensitivity);
      audioMode   = "on_device";
    } else {
      audioMode = "unavailable";
    }
  }

  const flagged =
    textFlags.length > 0 || audioFlags.length > 0 || imageResult.tier === "concern";

  // ── Which checks actually ran on this Short — shown in the dashboard so a
  // parent can tell e.g. "audio scan didn't run" from "audio scan ran and
  // found nothing."
  const checksRun = {
    title: true, // title/channel keyword scan always runs
    image: dataUrl ? true : false,
    audio: audioMode === "on_device",
  };

  // ── Snapshot thumbnail ───────────────────────────────────────────────────
  // Only generated when enabled, and (by default) only for flagged Shorts so
  // we're not silently building an image library of everything a kid watches.
  let snapshot = null;
  if (dataUrl && settings.saveSnapshots && (flagged || settings.saveSnapshotsAllShorts)) {
    snapshot = await makeThumbnail(dataUrl);
  }

  await saveResult({
    ts:            now,
    videoId:       payload.videoId,
    url:           payload.url,
    title:         payload.title,
    channel:       payload.channel,
    category:      imageResult.category,
    categoryTier:  imageResult.tier,
    imageLabel:    imageResult.label,
    imageConfidence: imageResult.confidence,
    textFlags,
    audioFlags,
    transcript:    transcript ? transcript.slice(0, 400) : "",
    flagged,
    sensitivity,
    visionMode, // "claude" | "on_device" | "none"
    audioMode,  // "on_device" | "unavailable" | "none"
    checksRun,  // { title, image, audio } — which checks actually ran
    snapshot,   // small base64 JPEG thumbnail, or null
  });

  // ── Auto-skip ─────────────────────────────────────────────────────────────
  // If the Short was flagged, tell the content script to skip to the next one.
  // Delay of 1500ms so the log entry is fully saved before navigation fires,
  // and so the skip doesn't feel instant/jarring to the child.
  if (flagged && tab?.id) {
    setTimeout(() => {
      chrome.tabs.sendMessage(tab.id, {
        type: "SG_SKIP_SHORT",
        videoId: payload.videoId,
      }).catch(() => {
        // Tab may have navigated away already — silently ignore
      });
    }, 1500);
  }
}

// ── Message listener ──────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === "SG_CLASSIFY_SHORT" && sender.tab) {
    handleClassify(msg.payload, sender.tab).catch(console.error);
  }
  return false;
});