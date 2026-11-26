(function () {
  const host = (location.hostname || '').toLowerCase();
  const isYT = host.includes('youtube.com');
  const isX = host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com');
  if (!isYT && !isX) return;

  function logJs(msg) {
    try {
      if (window.SignalBridge && typeof window.SignalBridge.logJs === 'function') {
        window.SignalBridge.logJs(msg);
      }
    } catch (_) {}
  }

  function ensureStyle() {
    if (document.getElementById('sb-distraction-css')) return true;
    const parent = document.head || document.documentElement;
    if (!parent) return false;
    const style = document.createElement('style');
    style.id = 'sb-distraction-css';
    style.textContent = `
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
        height: 0 !important;
        min-height: 0 !important;
        margin: 0 !important;
        padding: 0 !important;
        border: 0 !important;
        overflow: hidden !important;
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

      ${isX ? `
        /* On X's virtualized timeline (TanStack Virtual), height: 0 (display:none) is ignored and falls back to 400px estimateSize!
           Using a non-zero 1px invisible collapsed block makes the virtualizer measure 1px and slide content below right up with ZERO blank gap. */
        .sb-hidden {
          display: block !important;
          height: 1px !important;
          min-height: 1px !important;
          max-height: 1px !important;
          margin: 0 !important;
          padding: 0 !important;
          border: 0 !important;
          overflow: hidden !important;
          visibility: hidden !important;
          opacity: 0 !important;
          pointer-events: none !important;
        }
        .sb-hidden * {
          display: none !important;
        }

        /* Distraction UI elements on X (hide parent nav flex-1 wrapper too so remaining icons stay symmetrical) */
        nav > div:has(> a[href="/explore"]),
        nav > div:has(> a[href^="/explore?"]),
        nav > div:has(> a[href="/i/grok"]),
        nav > div:has(> a[href^="/i/grok"]),
        nav > div:has(> a[href="/i/premium_sign_up"]),
        a[href="/explore"],
        a[href^="/explore?"],
        a[href="/i/grok"],
        a[href^="/i/grok"],
        a[href="/i/premium_sign_up"],
        [data-testid="sidebarColumn"],
        [aria-label="Timeline: Trending now"],
        aside[aria-label="Who to follow"],
        [data-testid="placementTracking"],
        [data-testid="promotedIndicator"] {
          display: none !important;
        }

        /* Frame-0 CSS collapse of X ads (feed + replies) to 1px invisible so virtualizer slides posts below right up */
        li:has(a[href*="twclid="]) > *,
        li:has([data-testid="placementTracking"]) > *,
        li:has([data-testid="promotedIndicator"]) > *,
        [data-testid="cellInnerDiv"]:has(a[href*="twclid="]),
        [data-testid="cellInnerDiv"]:has([data-testid="placementTracking"]),
        [data-testid="cellInnerDiv"]:has(.sb-hidden) {
          display: block !important;
          height: 1px !important;
          min-height: 1px !important;
          max-height: 1px !important;
          padding: 0 !important;
          margin: 0 !important;
          border: 0 !important;
          overflow: hidden !important;
          visibility: hidden !important;
          opacity: 0 !important;
          pointer-events: none !important;
        }
        li:has(a[href*="twclid="]) > * *,
        li:has([data-testid="placementTracking"]) > * *,
        li:has([data-testid="promotedIndicator"]) > * * {
          display: none !important;
        }
      ` : ''}

      ${isYT ? `
        ytm-reel-shelf-renderer,
        ytm-shorts-lockup-view-model,
        ytm-shorts-lockup-view-model-v2,
        ytm-promoted-sparkles-web-renderer,
        ytm-promoted-video-renderer,
        ytm-ad-slot-renderer,
        ad-slot-renderer,
        a[href^="/shorts/"],
        a[href*="/shorts/"],
        ytm-pivot-bar-item-renderer:has(.pivot-shorts),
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
  if (!document.body) {
    document.addEventListener('DOMContentLoaded', () => ensureStyle(), { once: true });
    return;
  }
  if (window.__signalBrowserInjected) {
    if (window.__sbScanNow) window.__sbScanNow();
    return;
  }
  window.__signalBrowserInjected = true;

  const verdictMap = new Map(); // id -> { allow: boolean, topic?: string }
  const inflightSet = new Set();

  function reportStats() {
    let kept = 0;
    let hidden = 0;
    verdictMap.forEach((v) => {
      if (v.allow) kept++;
      else hidden++;
    });
    try {
      if (window.SignalBridge && typeof window.SignalBridge.onStats === 'function') {
        window.SignalBridge.onStats(isYT ? 'yt' : 'x', kept, hidden, inflightSet.size);
      }
    } catch (_) {}
  }

  // Strictly idempotent state transition — zero DOM writes if element already matches target state
  function setElementState(target, id, state, topic) {
    if (target.dataset.sbId === id && target.dataset.sbState === state) {
      return;
    }
    target.dataset.sbId = id;
    target.dataset.sbState = state;
    target.classList.toggle('sb-pending', state === 'pending');
    target.classList.toggle('sb-allowed', state === 'allowed');
    target.classList.toggle('sb-hidden', state === 'hidden');

    if (window.__SB_SHOW_BADGE && state === 'allowed' && topic && !target.querySelector(':scope > .sb-badge')) {
      const badge = document.createElement('div');
      badge.className = 'sb-badge';
      badge.textContent = `SIGNAL · ${topic}`;
      target.insertBefore(badge, target.firstChild);
    }
  }

  function applyStateToElement(target, id) {
    if (verdictMap.has(id)) {
      const verdict = verdictMap.get(id);
      setElementState(target, id, verdict.allow ? 'allowed' : 'hidden', verdict.topic);
      return true;
    }
    setElementState(target, id, 'pending', '');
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
    reportStats();
  };

  function isXDetailThreadPage() {
    return isX && /\/status\/\d+/.test(location.pathname);
  }

  function getFocalXStatusId() {
    if (!isX) return null;
    const m = location.pathname.match(/\/status\/(\d+)/);
    return m ? `x:${m[1]}` : null;
  }

  function isAdElement(el, rawText) {
    if (el.querySelector('a[href*="twclid="], [data-testid="placementTracking"], [data-testid="promotedIndicator"], ytm-ad-slot-renderer, ad-slot-renderer')) {
      return true;
    }
    if (/\bad from\s+\S+/i.test(rawText)) {
      return true;
    }
    // Check all leaf text nodes (handles both top-right "Ad" badge next to username and bottom "Ad from domain.com" div/span)
    const leaves = el.querySelectorAll('span, div, a, p');
    for (const node of leaves) {
      if (node.children.length > 0) continue;
      const t = (node.textContent || '').trim();
      if (!t || t.length > 60) continue;
      const low = t.toLowerCase();
      if (low === 'ad' || low === 'promoted' || low === 'sponsored' || low.startsWith('ad from ')) {
        return true;
      }
    }
    // Additional X-specific ad signal: analytics link present with no normal /status/<id> timestamp link
    if (isX) {
      const hasAnalytics = !!el.querySelector('a[href*="/status/"][href$="/analytics"]');
      if (hasAnalytics) {
        const links = Array.from(el.querySelectorAll('a[href*="/status/"]'));
        const hasPlainStatusLink = links.some((a) => /\/status\/\d+$/.test(a.getAttribute('href') || ''));
        if (!hasPlainStatusLink) return true;
      }
    }
    return false;
  }

  // On X's 2026 x-web DOM, tweets sit inside: <ul> -> <li style="position:absolute;transform:..."> -> <div role="link" (border-bottom + padding)> -> <article>
  // Hiding the direct child <div> inside <li> removes both the post AND its padding + thin border separator cleanly while keeping <li> stable for X's ResizeObserver.
  function getXRowTarget(articleEl) {
    const li = articleEl.closest('li');
    if (li && li.firstElementChild) {
      return li.firstElementChild;
    }
    const legacyCell = articleEl.closest('[data-testid="cellInnerDiv"]');
    if (legacyCell) return legacyCell;
    const linkWrapper = articleEl.closest('div[role="link"]');
    if (linkWrapper) return linkWrapper;
    return articleEl;
  }

  function findXTopLevelArticles() {
    // Only top-level <article> elements (exclude nested quote-tweet <article>s inside another <article>)
    return Array.from(document.querySelectorAll('article')).filter(
      (el) => !el.parentElement || !el.parentElement.closest('article')
    );
  }

  function extractXCard(articleEl) {
    const rowTarget = getXRowTarget(articleEl);
    const rawText = (articleEl.innerText || '').replace(/\s+/g, ' ').trim();

    const statusLinks = articleEl.querySelectorAll('a[href*="/status/"]');
    let canonicalId = null;
    for (const a of statusLinks) {
      const href = a.getAttribute('href') || '';
      const m = href.match(/\/status\/(\d+)/);
      if (m) {
        canonicalId = `x:${m[1]}`;
        break;
      }
    }

    // Always catch & immediately hide ads (both in main feed AND in reply areas!)
    if (isAdElement(articleEl, rawText)) {
      const adId = canonicalId || `x:ad:${rawText.slice(0, 48)}`;
      if (!verdictMap.has(adId)) {
        verdictMap.set(adId, { allow: false, topic: 'Ad' });
      }
      setElementState(rowTarget, adId, 'hidden', 'Ad');
      return { handled: true };
    }

    if (!canonicalId) return null;

    // On detail thread /status/<id> pages: ads above are already hidden; keep the focal post and normal replies visible without jitter
    if (isXDetailThreadPage()) {
      setElementState(rowTarget, canonicalId, 'allowed', '');
      return { handled: true };
    }

    if (rawText.length < 4) return null;

    return {
      handled: false,
      target: rowTarget,
      item: {
        id: canonicalId,
        platform: 'x',
        text: rawText.slice(0, 650),
      },
    };
  }

  function findYTCards() {
    return Array.from(
      document.querySelectorAll(
        'ytm-rich-item-renderer, ytm-video-with-context-renderer, ytm-compact-video-renderer, ytm-video-renderer'
      )
    );
  }

  function extractYTCard(el) {
    const rawText = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (el.querySelector('a[href*="/shorts/"]') || el.closest('ytm-reel-shelf-renderer') || isAdElement(el, rawText)) {
      setElementState(el, `yt:ad:${rawText.slice(0, 32)}`, 'hidden', 'Ad');
      return { handled: true };
    }
    const link = el.querySelector('a[href*="/watch?v="]');
    if (!link) return null;
    const href = link.getAttribute('href') || '';
    const m = href.match(/[?&]v=([A-Za-z0-9_-]{6,})/);
    if (!m) return null;

    const canonicalId = `yt:${m[1]}`;
    if (rawText.length < 3) return null;

    return {
      handled: false,
      target: el,
      item: {
        id: canonicalId,
        platform: 'yt',
        text: rawText.slice(0, 600),
      },
    };
  }

  let scanTimer = null;
  let diagLogged = false;

  function scanFeed() {
    ensureStyle();

    if (isYT) {
      document.querySelectorAll('ytm-pivot-bar-item-renderer').forEach((tab) => {
        const t = (tab.innerText || '').trim().toLowerCase();
        if (t === 'shorts') tab.classList.add('sb-hidden');
      });
    }

    const cards = isYT ? findYTCards() : findXTopLevelArticles();
    if (!diagLogged && cards.length > 0) {
      diagLogged = true;
      logJs(`scanFeed host=${host} path=${location.pathname} cards=${cards.length}`);
    }

    const batch = [];
    let statsChanged = false;
    cards.forEach((el) => {
      const res = isYT ? extractYTCard(el) : extractXCard(el);
      if (!res) return;
      if (res.handled) {
        statsChanged = true;
        return;
      }

      const resolved = applyStateToElement(res.target, res.item.id);
      if (!resolved && !inflightSet.has(res.item.id)) {
        inflightSet.add(res.item.id);
        batch.push(res.item);
      }
    });

    if (batch.length > 0 && window.SignalBridge && typeof window.SignalBridge.classifyBatch === 'function') {
      reportStats();
      for (let i = 0; i < batch.length; i += 12) {
        window.SignalBridge.classifyBatch(JSON.stringify(batch.slice(i, i + 12)));
      }
    } else if (statsChanged) {
      reportStats();
    }
  }

  window.__sbScanNow = scanFeed;

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanFeed();
    }, 150);
  }

  // Observe ONLY structural DOM additions/removals (never attributes, and no scroll listener) to prevent virtualizer feedback loops
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.addedNodes && m.addedNodes.length > 0) {
        scheduleScan();
        return;
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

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

  logJs(`injected host=${host} path=${location.pathname}`);
  scanFeed();
})();
