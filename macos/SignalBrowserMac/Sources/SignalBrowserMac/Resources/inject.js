(function () {
  const host = (location.hostname || '').toLowerCase();
  const isYT = host.includes('youtube.com');
  const isX = host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com');
  if (!isYT && !isX) return;

  // =========================================================================
  // 1. YouTube Multi-Layer Ad Blocker (Runs immediately at document_start)
  // =========================================================================
  if (isYT && !window.__sbYtAdblockInstalled) {
    window.__sbYtAdblockInstalled = true;

    function pruneYouTubeAds(obj) {
      if (!obj || typeof obj !== 'object') return obj;
      try {
        if ('adPlacements' in obj) obj.adPlacements = [];
        if ('playerAds' in obj) obj.playerAds = [];
        if ('adSlots' in obj) obj.adSlots = [];
        if ('adBreakHeartbeatParams' in obj) delete obj.adBreakHeartbeatParams;
        if (obj.playerResponse && typeof obj.playerResponse === 'object') {
          pruneYouTubeAds(obj.playerResponse);
        }
      } catch (_) {}
      return obj;
    }

    try {
      let _ytPlayerResp = window.ytInitialPlayerResponse;
      if (_ytPlayerResp) pruneYouTubeAds(_ytPlayerResp);
      Object.defineProperty(window, 'ytInitialPlayerResponse', {
        configurable: true,
        get() {
          return _ytPlayerResp;
        },
        set(val) {
          _ytPlayerResp = pruneYouTubeAds(val);
        },
      });
    } catch (_) {}

    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = async function (input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (/\/(api\/stats\/ads|pagead\/|ptracking|get_midroll_info)/i.test(url)) {
          return new Response('', { status: 204 });
        }
        const resp = await origFetch.apply(this, arguments);
        if (url.includes('/youtubei/v1/player') || url.includes('/youtubei/v1/next')) {
          try {
            const clone = resp.clone();
            const json = await clone.json();
            pruneYouTubeAds(json);
            const headers = new Headers(resp.headers);
            headers.delete('content-length');
            headers.delete('content-encoding');
            return new Response(JSON.stringify(json), {
              status: resp.status,
              statusText: resp.statusText,
              headers,
            });
          } catch (_) {
            return resp;
          }
        }
        return resp;
      };
    }

    let savedMutedBeforeAd = null;
    function skipActiveYouTubeAd() {
      const player = document.querySelector('.html5-video-player');
      const video = document.querySelector('video.html5-main-video');
      const adShowing = player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'));

      if (adShowing && video) {
        if (savedMutedBeforeAd === null) savedMutedBeforeAd = video.muted;
        video.muted = true;
        if (isFinite(video.duration) && video.duration > 0) {
          video.currentTime = video.duration;
        } else {
          video.playbackRate = 16;
        }
        const skipBtn = document.querySelector(
          '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button__text'
        );
        if (skipBtn) skipBtn.click();
      } else if (!adShowing && video && savedMutedBeforeAd !== null) {
        video.muted = savedMutedBeforeAd;
        if (video.playbackRate > 4) video.playbackRate = 1;
        savedMutedBeforeAd = null;
      }

      const enforcement = document.querySelector('ytd-enforcement-message-view-model');
      if (enforcement) {
        const dialog = enforcement.closest('tp-yt-paper-dialog');
        if (dialog) dialog.remove();
        if (video && video.paused) video.play().catch(() => {});
      }
    }

    setInterval(skipActiveYouTubeAd, 150);
  }

  // =========================================================================
  // 2. Distraction & Ad Stripping CSS (Android 2026 X parity + Desktop YT)
  // =========================================================================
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

      /* True zero-height hide for non-virtualized UI (sidebars, nav tabs, banners) */
      .sb-sidebar-hidden {
        display: none !important;
        height: 0 !important;
        margin: 0 !important;
        padding: 0 !important;
        border: 0 !important;
      }

      /* Desktop & Mobile X / Twitter: exact Android 1px virtualizer collapse + Frame-0 ad blocking + balanced sidebar */
      ${isX ? `
        /* On X's 2026 virtualized timeline (TanStack Virtual: <ul> -> <li> -> <div>), height: 0 (display:none) is ignored
           and falls back to ~300-400px estimateSize, leaving blank white gaps!
           Using a non-zero 1px invisible block (matching Android inject.js) makes the virtualizer measure 1px
           and slide all posts below right up with ZERO blank gap. */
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
        [data-testid="cellInnerDiv"]:has(> .sb-hidden) {
          border: 0 !important;
          margin: 0 !important;
          padding: 0 !important;
        }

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
        a[href="/i/verified-orgs-signup"],
        [aria-label="Timeline: Trending now"],
        aside[aria-label="Who to follow"],
        aside[aria-label*="Subscribe"],
        aside[aria-label*="Premium"],
        [data-testid="placementTracking"],
        [data-testid="promotedIndicator"],
        [data-testid="sidebarColumn"] nav[aria-label="Footer"] {
          display: none !important;
        }

        /* Frame-0 CSS collapse of X ads (feed + post replies) to 1px invisible */
        li:has(a[href*="twclid="]) > *,
        li:has([data-testid="placementTracking"]) > *,
        li:has([data-testid="promotedIndicator"]) > *,
        [data-testid="cellInnerDiv"]:has(a[href*="twclid="]) > *,
        [data-testid="cellInnerDiv"]:has([data-testid="placementTracking"]) > *,
        [data-testid="cellInnerDiv"]:has([data-testid="promotedIndicator"]) > * {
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
        li:has([data-testid="promotedIndicator"]) > * *,
        [data-testid="cellInnerDiv"]:has(a[href*="twclid="]) > * *,
        [data-testid="cellInnerDiv"]:has([data-testid="placementTracking"]) > * *,
        [data-testid="cellInnerDiv"]:has([data-testid="promotedIndicator"]) > * * {
          display: none !important;
        }

        /* Native X-styled Focus Filter card inside X right sidebar */
        #sb-focus-card {
          margin-top: 16px;
          padding: 14px 16px;
          border-radius: 16px;
          border: 1px solid var(--sb-border, rgb(239, 243, 244));
          background: var(--sb-bg, rgb(255, 255, 255));
          color: var(--sb-fg, rgb(15, 20, 25));
          font-family: TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          line-height: 1.35;
        }
        #sb-focus-card .sb-card-title {
          font-size: 20px;
          font-weight: 800;
          letter-spacing: -0.02em;
          margin-bottom: 12px;
        }
        #sb-focus-card .sb-topic-list {
          display: flex;
          flex-direction: column;
        }
        #sb-focus-card .sb-topic-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 9px 0;
          border-top: 1px solid var(--sb-border, rgb(239, 243, 244));
        }
        #sb-focus-card .sb-topic-row:first-child {
          border-top: none;
          padding-top: 2px;
        }
        #sb-focus-card .sb-topic-name {
          font-size: 15px;
          font-weight: 700;
          color: var(--sb-fg, rgb(15, 20, 25));
        }
        #sb-focus-card .sb-topic-count {
          font-size: 13px;
          font-weight: 500;
          font-variant-numeric: tabular-nums;
          color: var(--sb-muted, rgb(83, 100, 113));
        }
        #sb-focus-card .sb-card-foot {
          margin-top: 10px;
          padding-top: 10px;
          border-top: 1px solid var(--sb-border, rgb(239, 243, 244));
          font-size: 13px;
          color: var(--sb-muted, rgb(83, 100, 113));
        }
      ` : ''}

      /* Desktop & Mobile YouTube distraction + full companion/watch/feed ad stripping */
      ${isYT ? `
        /* Shorts */
        ytd-reel-shelf-renderer,
        ytd-rich-shelf-renderer[is-shorts],
        ytd-rich-section-renderer:has(ytd-rich-shelf-renderer[is-shorts]),
        ytd-rich-section-renderer:has(ytd-reel-shelf-renderer),
        ytm-reel-shelf-renderer,
        ytm-shorts-lockup-view-model,
        ytm-shorts-lockup-view-model-v2,
        a[href^="/shorts/"],
        a[href*="/shorts/"],
        ytd-guide-entry-renderer:has(a[title="Shorts"]),
        ytd-mini-guide-entry-renderer[aria-label="Shorts"],
        ytm-pivot-bar-item-renderer:has(.pivot-shorts),

        /* Feed, Masthead, Player & Top-Right Watch Companion Ads */
        ytd-ad-slot-renderer,
        ytd-in-feed-ad-layout-renderer,
        ytd-banner-promo-renderer,
        ytd-display-ad-renderer,
        ytd-promoted-sparkles-web-renderer,
        ytd-promoted-sparkles-text-search-renderer,
        ytd-promoted-video-renderer,
        ytd-companion-slot-renderer,
        ytd-action-companion-ad-renderer,
        ytd-image-companion-renderer,
        ytd-video-masthead-ad-v3-renderer,
        ytd-primetime-promo-renderer,
        ytd-player-legacy-desktop-watch-ads-renderer,
        ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"],
        ytd-engagement-panel-section-list-renderer[target-id*="shopping"],
        ytd-enforcement-message-view-model,
        tp-yt-paper-dialog:has(ytd-enforcement-message-view-model),
        #player-ads,
        #masthead-ad,
        #offer-module,
        #secondary #player-ads,
        #secondary ytd-ad-slot-renderer,
        #secondary ytd-companion-slot-renderer,
        #secondary ytd-action-companion-ad-renderer,
        #secondary ytd-image-companion-renderer,
        #secondary ytd-promoted-sparkles-web-renderer,
        #secondary ytd-merch-shelf-renderer,
        .ytp-ad-overlay-container,
        .ytp-ad-message-container,
        .ytp-ad-module,
        ytm-promoted-sparkles-web-renderer,
        ytm-promoted-video-renderer,
        ytm-ad-slot-renderer,
        ad-slot-renderer,

        /* Comments, Up Next sidebar & Endscreens */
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

        /* Hide the watch-page right sidebar column completely (kills all top-right companion/sponsored ads + empty void)
           unless a user explicitly opens a non-ad panel like Chapters or Transcript */
        ytd-watch-flexy #secondary:not(:has(ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"]:not([target-id*="ad"]))) {
          display: none !important;
        }
        ytd-watch-flexy #primary {
          margin-left: auto !important;
          margin-right: auto !important;
        }
      ` : ''}
    `;
    parent.appendChild(style);
    return true;
  }

  ensureStyle();
  if (!document.body) {
    document.addEventListener('DOMContentLoaded', () => ensureStyle(), { once: true });
  }
  if (window.__signalBrowserInjected) {
    if (window.__sbScanNow) window.__sbScanNow();
    return;
  }
  window.__signalBrowserInjected = true;

  const verdictMap = new Map(); // id -> { allow: boolean, topic?: string }
  const inflightSet = new Set();

  // =========================================================================
  // 3. X Right Sidebar Scrubber + Native X-Styled Focus Filter Card
  // =========================================================================
  function syncCardTheme(card) {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/\d+/g);
      if (!m || m.length < 3) return;
      const r = Number(m[0]), g = Number(m[1]), b = Number(m[2]);
      if (r < 12 && g < 12 && b < 12) {
        card.style.setProperty('--sb-bg', '#000000');
        card.style.setProperty('--sb-border', '#2f3336');
        card.style.setProperty('--sb-fg', '#e7e9ea');
        card.style.setProperty('--sb-muted', '#71767b');
      } else if (r < 45 && g < 55 && b < 70) {
        card.style.setProperty('--sb-bg', '#15202b');
        card.style.setProperty('--sb-border', '#38444d');
        card.style.setProperty('--sb-fg', '#f7f9f9');
        card.style.setProperty('--sb-muted', '#8b98a5');
      } else {
        card.style.setProperty('--sb-bg', '#ffffff');
        card.style.setProperty('--sb-border', '#eff3f4');
        card.style.setProperty('--sb-fg', '#0f1419');
        card.style.setProperty('--sb-muted', '#536471');
      }
    } catch (_) {}
  }

  function updateXSidebar() {
    if (!isX) return;

    // Locate the right sidebar container across both classic X and 2026 x-web DOM
    let sidebar = document.querySelector('[data-testid="sidebarColumn"]');
    let searchEl = sidebar
      ? sidebar.querySelector('form[role="search"], input[data-testid="SearchBox_Search_Input"], input[placeholder*="Search" i], input[aria-label*="Search" i], input[type="search"]')
      : null;

    if (!searchEl) {
      // Fallback: find the Search input on the right half of the viewport
      const inputs = Array.from(
        document.querySelectorAll('form[role="search"], input[data-testid="SearchBox_Search_Input"], input[placeholder*="Search" i], input[aria-label*="Search" i], input[type="search"]')
      );
      for (const inp of inputs) {
        const rect = inp.getBoundingClientRect();
        if (rect.width > 120 && rect.left > window.innerWidth * 0.5) {
          searchEl = inp;
          break;
        }
      }
      if (!sidebar && searchEl) {
        // Walk up to the right-column container (width between 260 and 460px)
        let cur = searchEl.parentElement;
        while (cur && cur !== document.body) {
          const r = cur.getBoundingClientRect();
          if (r.width >= 260 && r.width <= 460 && r.left > window.innerWidth * 0.5) {
            sidebar = cur;
          }
          cur = cur.parentElement;
        }
      }
    }

    if (!sidebar || !searchEl) return;

    // Step 1: Climb from searchEl to the complete Search pill wrapper (preserving magnifying glass icon & clear button)
    let searchBox = searchEl.closest('form[role="search"]') || searchEl;
    while (searchBox.parentElement && searchBox.parentElement !== sidebar) {
      const parentRect = searchBox.parentElement.getBoundingClientRect();
      // Stop climbing as soon as parent becomes taller than a single Search bar (> 72px), meaning it holds other sidebar cards
      if (parentRect.height > 72) break;
      searchBox = searchBox.parentElement;
    }

    // Step 2: Spine-pruning — walk from searchBox up to sidebar and hide EVERY sibling card/separator/footer
    // using true display:none (.sb-sidebar-hidden), leaving ONLY Search and #sb-focus-card.
    let anchorSlot = searchBox;
    let anchorParent = searchBox.parentElement;
    let cur = searchBox;
    while (cur && cur.parentElement && cur !== sidebar) {
      const parent = cur.parentElement;
      const siblings = Array.from(parent.children);
      if (siblings.length > 1) {
        anchorSlot = cur;
        anchorParent = parent;
        for (const sib of siblings) {
          if (sib === cur || sib.id === 'sb-focus-card' || sib.contains(searchEl)) continue;
          if (sib.querySelector && sib.querySelector('#sb-focus-card')) continue;
          sib.classList.add('sb-sidebar-hidden');
        }
      }
      cur = parent;
    }

    if (!anchorParent) return;

    // Step 3: Place #sb-focus-card directly underneath the Search slot with clean 16px spacing
    let card = document.getElementById('sb-focus-card');
    if (!card) {
      card = document.createElement('div');
      card.id = 'sb-focus-card';
    }
    if (card.parentElement !== anchorParent || card.previousElementSibling !== anchorSlot) {
      anchorParent.insertBefore(card, anchorSlot.nextSibling);
    }

    // Pixel-exact gap guard when X uses a sticky/fixed Search wrapper
    const searchRect = searchBox.getBoundingClientRect();
    const prevMargin = parseFloat(card.style.marginTop || '16') || 16;
    const cardRect = card.getBoundingClientRect();
    if (searchRect.height > 0 && cardRect.height > 0) {
      const naturalTop = cardRect.top - prevMargin;
      const desiredMargin = Math.max(16, Math.round(searchRect.bottom + 16 - naturalTop));
      if (Math.abs(desiredMargin - prevMargin) > 2) {
        card.style.marginTop = `${desiredMargin}px`;
      }
    }

    syncCardTheme(card);

    const topics = Array.isArray(window.__SB_TOPICS) && window.__SB_TOPICS.length > 0
      ? window.__SB_TOPICS
      : ['AI', 'Research', 'Science', 'Tech'];
    const topicCounts = new Map(topics.map((t) => [t, 0]));
    verdictMap.forEach((v) => {
      if (!v.allow || !v.topic) return;
      for (const t of topics) {
        if (t.toLowerCase() === v.topic.toLowerCase()) {
          topicCounts.set(t, (topicCounts.get(t) || 0) + 1);
          break;
        }
      }
    });

    const rowsHTML = topics
      .map((t) => {
        const n = topicCounts.get(t) || 0;
        const label = n === 1 ? '1 post' : `${n} posts`;
        return `<div class="sb-topic-row"><span class="sb-topic-name">${t}</span><span class="sb-topic-count">${label}</span></div>`;
      })
      .join('');

    const signature = `${topics.join(',')}:${Array.from(topicCounts.values()).join(',')}`;
    if (card.dataset.sbSig !== signature) {
      card.dataset.sbSig = signature;
      card.innerHTML = `
        <div class="sb-card-title">Focus Filter</div>
        <div class="sb-topic-list">${rowsHTML}</div>
        <div class="sb-card-foot">Trending, news, who to follow &amp; ads are hidden.</div>
      `;
    }
  }

  // =========================================================================
  // 4. Feed & Reply Screening (Android 2026 X Ad Blocker + Idempotent States)
  // =========================================================================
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
    updateXSidebar();
  };

  function isXDetailThreadPage() {
    return isX && /\/status\/\d+/.test(location.pathname);
  }

  function isAdElement(el, rawText) {
    if (
      el.querySelector(
        'a[href*="twclid="], [data-testid="placementTracking"], [data-testid="promotedIndicator"], ytd-ad-slot-renderer, ytd-in-feed-ad-layout-renderer, ytd-promoted-sparkles-web-renderer, ytd-companion-slot-renderer, ytm-ad-slot-renderer, ad-slot-renderer'
      )
    ) {
      return true;
    }
    if (/\bad from\s+\S+/i.test(rawText)) {
      return true;
    }
    // Check all leaf text nodes (catches top-right "Ad" badge next to username and bottom "Ad from domain.com" on feed & replies)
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
    // X-specific ad signal: analytics link present without any normal /status/<id> timestamp link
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

  // Target the direct child inside <li> or [data-testid="cellInnerDiv"] (never the outer absolute-positioned slot itself)
  // so X's ResizeObserver measures 1px and slides all posts below right up with zero blank gap.
  function getXRowTarget(articleEl) {
    const li = articleEl.closest('li');
    if (li && li.firstElementChild) {
      return li.firstElementChild;
    }
    const legacyCell = articleEl.closest('[data-testid="cellInnerDiv"]');
    if (legacyCell) {
      return legacyCell.firstElementChild || legacyCell;
    }
    const linkWrapper = articleEl.closest('div[role="link"]');
    if (linkWrapper) return linkWrapper;
    return articleEl;
  }

  function findXTopLevelArticles() {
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

    // Always catch & immediately hide ads on BOTH main feed AND reply threads!
    if (isAdElement(articleEl, rawText)) {
      const adId = canonicalId || `x:ad:${rawText.slice(0, 48)}`;
      if (!verdictMap.has(adId)) {
        verdictMap.set(adId, { allow: false, topic: 'Ad' });
      }
      setElementState(rowTarget, adId, 'hidden', 'Ad');
      return { handled: true };
    }

    if (!canonicalId) return null;

    // On detail thread /status/<id> pages: ads above are already hidden; keep focal post & normal replies visible cleanly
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

  function postBatchToNative(items) {
    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.signalBridge) {
      window.webkit.messageHandlers.signalBridge.postMessage(items);
    }
  }

  function scanFeed() {
    ensureStyle();
    updateXSidebar();

    if (isYT) {
      document.querySelectorAll('ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer, ytm-pivot-bar-item-renderer').forEach((tab) => {
        const t = (tab.innerText || tab.getAttribute('aria-label') || '').trim().toLowerCase();
        if (t === 'shorts') tab.classList.add('sb-hidden');
      });
    }

    const cards = isYT ? findYTCards() : findXTopLevelArticles();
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

    if (batch.length > 0) {
      updateXSidebar();
      for (let i = 0; i < batch.length; i += 12) {
        postBatchToNative(batch.slice(i, i + 12));
      }
    } else if (statsChanged) {
      updateXSidebar();
    }
  }

  window.__sbScanNow = scanFeed;

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanFeed();
    }, 140);
  }

  function startObserver() {
    const target = document.body || document.documentElement;
    if (!target) {
      setTimeout(startObserver, 50);
      return;
    }
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.addedNodes && m.addedNodes.length > 0) {
          scheduleScan();
          return;
        }
      }
    });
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

  startObserver();
})();
