(function () {
  const host = (location.hostname || '').toLowerCase();
  const isYT = host.includes('youtube.com');
  const isX = host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com');
  if (!isYT && !isX) return;

  function ensureStyle() {
    if (document.getElementById('sb-distraction-css')) return true;
    const parent = document.head || document.documentElement;
    if (!parent) return false;
    const style = document.createElement('style');
    style.id = 'sb-distraction-css';
    style.textContent = `
      /* Shared SignalBrowser screening states */
      .sb-pending {
        filter: blur(10px) !important;
        opacity: 0.14 !important;
        pointer-events: none !important;
        transition: opacity 140ms ease, filter 140ms ease !important;
      }
      .sb-allowed {
        filter: none !important;
        opacity: 1 !important;
        pointer-events: auto !important;
        transition: opacity 140ms ease, filter 140ms ease !important;
      }
      .sb-hidden {
        display: none !important;
      }
      .sb-badge {
        display: inline-block;
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.04em;
        padding: 2px 6px;
        margin: 4px 8px 2px 8px;
        border-radius: 999px;
        background: rgba(91, 140, 255, 0.18);
        color: #8ab4ff;
        border: 1px solid rgba(91, 140, 255, 0.35);
      }

      /* Desktop & Mobile X / Twitter distraction stripping */
      ${isX ? `
        a[href="/explore"],
        a[href^="/explore?"],
        a[href="/i/grok"],
        a[href^="/i/grok"],
        a[href="/i/premium_sign_up"],
        a[href="/i/verified-orgs-signup"],
        [data-testid="sidebarColumn"],
        [aria-label="Timeline: Trending now"],
        aside[aria-label="Who to follow"],
        [data-testid="placementTracking"] {
          display: none !important;
        }
      ` : ''}

      /* Desktop & Mobile YouTube distraction stripping */
      ${isYT ? `
        ytd-reel-shelf-renderer,
        ytd-rich-shelf-renderer[is-shorts],
        ytd-rich-section-renderer:has(ytd-rich-shelf-renderer[is-shorts]),
        ytd-rich-section-renderer:has(ytd-reel-shelf-renderer),
        ytm-reel-shelf-renderer,
        ytm-shorts-lockup-view-model,
        ytm-shorts-lockup-view-model-v2,
        ytd-ad-slot-renderer,
        ytd-in-feed-ad-layout-renderer,
        ytm-promoted-sparkles-web-renderer,
        ytm-promoted-video-renderer,
        ytm-ad-slot-renderer,
        ad-slot-renderer,
        a[href^="/shorts/"],
        a[href*="/shorts/"],
        ytd-guide-entry-renderer:has(a[title="Shorts"]),
        ytd-mini-guide-entry-renderer[aria-label="Shorts"],
        ytm-pivot-bar-item-renderer:has(.pivot-shorts),
        ytd-comments#comments,
        #secondary #related,
        ytd-watch-next-secondary-results-renderer,
        .ytp-ce-element,
        .ytp-endscreen-content,
        ytd-merch-shelf-renderer,
        ytm-comment-section-header-renderer,
        ytm-comments-entry-point-header-renderer,
        ytm-item-section-renderer[section-identifier="related-items"],
        ytm-item-section-renderer[section-identifier="comments-entry-point"] {
          display: none !important;
        }
      ` : ''}
    `;
    parent.appendChild(style);
    return true;
  }

  ensureStyle();
  if (window.__signalBrowserInjected) {
    if (window.__sbScanNow) window.__sbScanNow();
    return;
  }
  window.__signalBrowserInjected = true;

  const verdictMap = new Map(); // id -> { allow: boolean, topic?: string }
  const inflightSet = new Set();

  function applyStateToElement(el, id) {
    el.dataset.sbId = id;
    if (verdictMap.has(id)) {
      const verdict = verdictMap.get(id);
      el.classList.remove('sb-pending', 'sb-allowed', 'sb-hidden');
      el.classList.add(verdict.allow ? 'sb-allowed' : 'sb-hidden');
      if (window.__SB_SHOW_BADGE && verdict.allow && verdict.topic && !el.querySelector(':scope > .sb-badge')) {
        const badge = document.createElement('div');
        badge.className = 'sb-badge';
        badge.textContent = `SIGNAL · ${verdict.topic}`;
        el.insertBefore(badge, el.firstChild);
      }
      return true;
    }
    el.classList.remove('sb-allowed', 'sb-hidden');
    el.classList.add('sb-pending');
    return false;
  }

  window.__applyVerdicts = function (verdicts) {
    if (!Array.isArray(verdicts)) return;
    for (const item of verdicts) {
      if (!item || !item.id) continue;
      verdictMap.set(item.id, { allow: Boolean(item.allow), topic: item.topic || '' });
      inflightSet.delete(item.id);
      try {
        const nodes = document.querySelectorAll(`[data-sb-id="${CSS.escape(item.id)}"]`);
        nodes.forEach((el) => applyStateToElement(el, item.id));
      } catch (_) {}
    }
  };

  function getFocalXStatusId() {
    if (!isX) return null;
    const m = location.pathname.match(/\/status\/(\d+)/);
    return m ? `x:${m[1]}` : null;
  }

  function isAdElement(el, rawText) {
    if (
      el.querySelector(
        '[data-testid="placementTracking"], ytd-ad-slot-renderer, ytd-in-feed-ad-layout-renderer, ytm-ad-slot-renderer, ad-slot-renderer'
      )
    ) {
      return true;
    }
    const lower = rawText.toLowerCase();
    if (/^(ad from\b|sponsored\b|promoted\b|ad\s*·)/i.test(lower)) return true;
    if (/\bad from\s+[@\w]/i.test(lower.slice(0, 140))) return true;
    const spans = el.querySelectorAll('span, div[dir="ltr"]');
    for (const s of spans) {
      if (s.children.length > 0) continue;
      const t = (s.textContent || '').trim().toLowerCase();
      if (t === 'ad' || t === 'promoted' || t === 'sponsored' || t.startsWith('ad from ')) {
        return true;
      }
    }
    return false;
  }

  function hideCardCleanly(el) {
    el.classList.remove('sb-pending', 'sb-allowed');
    el.classList.add('sb-hidden');
    const cell = el.closest('[data-testid="cellInnerDiv"]');
    if (cell) cell.classList.add('sb-hidden');
  }

  function findXCards() {
    let cards = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
    if (cards.length > 0) return cards;
    cards = Array.from(document.querySelectorAll('[data-testid="cellInnerDiv"]')).filter((el) =>
      el.querySelector('a[href*="/status/"]')
    );
    if (cards.length > 0) return cards;
    return Array.from(document.querySelectorAll('article')).filter((el) =>
      el.querySelector('a[href*="/status/"]')
    );
  }

  function extractXCard(el) {
    const rawText = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (isAdElement(el, rawText)) {
      hideCardCleanly(el);
      return null;
    }
    const statusLinks = el.querySelectorAll('a[href*="/status/"]');
    let canonicalId = null;
    for (const a of statusLinks) {
      const href = a.getAttribute('href') || '';
      const m = href.match(/\/status\/(\d+)/);
      if (m) {
        canonicalId = `x:${m[1]}`;
        break;
      }
    }
    if (!canonicalId) return null;

    const focalId = getFocalXStatusId();
    if (focalId && canonicalId === focalId) {
      verdictMap.set(canonicalId, { allow: true, topic: 'Thread' });
    }

    if (rawText.length < 4) return null;
    return {
      id: canonicalId,
      platform: 'x',
      text: rawText.slice(0, 650),
    };
  }

  function findYTCards() {
    return Array.from(
      document.querySelectorAll(
        'ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytm-rich-item-renderer, ytm-video-with-context-renderer, ytm-compact-video-renderer, ytm-video-renderer'
      )
    );
  }

  function extractYTCard(el) {
    const rawText = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (
      el.querySelector('a[href*="/shorts/"]') ||
      el.closest('ytd-reel-shelf-renderer') ||
      el.closest('ytm-reel-shelf-renderer') ||
      el.closest('ytd-rich-shelf-renderer[is-shorts]') ||
      isAdElement(el, rawText)
    ) {
      el.classList.add('sb-hidden');
      return null;
    }
    const link = el.querySelector('a[href*="/watch?v="]');
    if (!link) return null;
    const href = link.getAttribute('href') || '';
    const m = href.match(/[?&]v=([A-Za-z0-9_-]{6,})/);
    if (!m) return null;

    const canonicalId = `yt:${m[1]}`;
    if (rawText.length < 3) return null;
    return {
      id: canonicalId,
      platform: 'yt',
      text: rawText.slice(0, 600),
    };
  }

  let scanTimer = null;

  function postBatchToNative(items) {
    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.signalBridge) {
      window.webkit.messageHandlers.signalBridge.postMessage(items);
    }
  }

  function scanFeed() {
    ensureStyle();

    if (isYT) {
      document.querySelectorAll('ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer, ytm-pivot-bar-item-renderer').forEach((tab) => {
        const t = (tab.innerText || tab.getAttribute('aria-label') || '').trim().toLowerCase();
        if (t === 'shorts') tab.classList.add('sb-hidden');
      });
    }

    const cards = isYT ? findYTCards() : findXCards();
    const batch = [];
    cards.forEach((el) => {
      const info = isYT ? extractYTCard(el) : extractXCard(el);
      if (!info) return;

      const resolved = applyStateToElement(el, info.id);
      if (!resolved && !inflightSet.has(info.id)) {
        inflightSet.add(info.id);
        batch.push(info);
      }
    });

    if (batch.length > 0) {
      for (let i = 0; i < batch.length; i += 12) {
        postBatchToNative(batch.slice(i, i + 12));
      }
    }
  }

  window.__sbScanNow = scanFeed;

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanFeed();
    }, 120);
  }

  function startObserver() {
    const target = document.body || document.documentElement;
    if (!target) {
      setTimeout(startObserver, 50);
      return;
    }
    const observer = new MutationObserver(scheduleScan);
    observer.observe(target, { childList: true, subtree: true });
    scanFeed();
  }

  const origPushState = history.pushState;
  history.pushState = function () {
    const ret = origPushState.apply(this, arguments);
    scheduleScan();
    return ret;
  };
  const origReplaceState = history.replaceState;
  history.replaceState = function () {
    const ret = origReplaceState.apply(this, arguments);
    scheduleScan();
    return ret;
  };
  window.addEventListener('popstate', scheduleScan);
  window.addEventListener('yt-navigate-finish', scheduleScan);
  window.addEventListener('scroll', scheduleScan, { passive: true });

  startObserver();
})();
