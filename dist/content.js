// ── Shorts Guardian — Content Script v1.3 ────────────────────────────────────
(function () {
  "use strict";

  let lastVideoId = null;

  function getVideoId() {
    const m = location.pathname.match(/\/shorts\/([^/?#]+)/);
    if (m) return m[1];
    return new URLSearchParams(location.search).get("v");
  }

  function getMetadata() {
    // Title — try Shorts-specific selectors first, fall back to page title
    const titleSelectors = [
      "h2.title",
      '[class*="ShortsVideoTitle"]',
      "yt-formatted-string.title",
      "#shorts-player h2",
      "ytd-shorts h2",
      "h2",
    ];
    let title = "";
    for (const sel of titleSelectors) {
      const el = document.querySelector(sel);
      if (el?.textContent?.trim()) {
        title = el.textContent.trim();
        break;
      }
    }
    if (!title) title = document.title.replace(" - YouTube", "").trim();

    // Channel — look for the channel name link
    const channelSelectors = [
      "ytd-channel-name a",
      '[class*="channelName"] a',
      ".yt-spec-button-view-model a",
      "a.yt-simple-endpoint[href^='/@']",
    ];
    let channel = "";
    for (const sel of channelSelectors) {
      const el = document.querySelector(sel);
      if (el?.textContent?.trim()) {
        channel = el.textContent.trim();
        break;
      }
    }

    return { title, channel };
  }

  function tryNotify() {
    if (!location.pathname.includes("/shorts/")) return;

    const videoId = getVideoId();
    if (!videoId || videoId === lastVideoId) return;

    // YouTube's Shorts feed sometimes updates the URL a moment before the
    // actual video transition/render finishes (especially when scrolling
    // quickly). Wait briefly and re-confirm the URL stuck before treating
    // this as "the current video" — otherwise we can log/link the wrong
    // (next) Short.
    setTimeout(() => {
      if (getVideoId() !== videoId) return; // URL moved on again — the next
                                              // observer tick will catch it
      if (videoId === lastVideoId) return;
      lastVideoId = videoId;

      const { title, channel } = getMetadata();

      chrome.runtime.sendMessage({
        type: "SG_CLASSIFY_SHORT",
        payload: { videoId, title, channel, url: location.href },
      }).catch(() => {
        // Extension may not be ready yet — silently ignore
      });
    }, 350);
  }

  // ── Auto-skip ────────────────────────────────────────────────────────────
  // Called by background.js after a flagged Short is confirmed in the log.
  // Simulates pressing the down-arrow key, which is YouTube's own Shorts
  // navigation — reliable across desktop and mobile web layouts.
  function skipToNext() {
    // Method 1: keyboard event (works on desktop YouTube)
    document.dispatchEvent(new KeyboardEvent("keydown", {
      key: "ArrowDown", code: "ArrowDown", keyCode: 40,
      bubbles: true, cancelable: true,
    }));

    // Method 2: click the next-video button as a fallback
    // YouTube renders this as a button with aria-label containing "next"
    setTimeout(() => {
      const nextBtn =
        document.querySelector('button[aria-label*="next" i]') ||
        document.querySelector('.navigation-button[aria-label*="next" i]') ||
        document.querySelector('#navigation-button-down button');
      if (nextBtn) nextBtn.click();
    }, 100);
  }

  // Listen for the skip command from background.js
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "SG_SKIP_SHORT" && msg.videoId === lastVideoId) {
      skipToNext();
    }
  });

  // Fire immediately and on YouTube's SPA navigation events
  tryNotify();
  window.addEventListener("yt-navigate-finish", tryNotify);

  // Fallback: watch for URL changes that don't fire the native event.
  // Debounced so rapid-fire DOM mutations during scroll don't queue up a
  // burst of redundant tryNotify() calls.
  let _lastUrl = location.href;
  let _mutationTimer = null;
  new MutationObserver(() => {
    if (location.href === _lastUrl) return;
    _lastUrl = location.href;
    clearTimeout(_mutationTimer);
    _mutationTimer = setTimeout(tryNotify, 50);
  }).observe(document.documentElement, { childList: true, subtree: true });
})();