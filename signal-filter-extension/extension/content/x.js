(() => {
  if (window.__xSignalFilterInstalled) return;
  window.__xSignalFilterInstalled = true;

  // Enable Frame-0 CSS rules immediately before async settings hydrate
  const root = document.documentElement;
  root.dataset.xfBlockAds = '1';
  root.dataset.xfHideDistractions = '1';
  root.dataset.xfBlockVideoReels = '1';
  root.dataset.xfPeek = '0';

  let settings = {
    enabled: true,
    blockAds: true,
    hideDistractions: true,
    blockVideoReels: true,
    showFocusCard: true,
    peekHidden: false,
    filterHomeFeedOnly: true,
    sites: {
      x: true,
      linkedin: true,
    },
    rubric: {
      showTopicBadge: false,
      topics: {
        AI: '',
        Science: '',
        Research: '',
        Tech: '',
        Startups: '',
        Opportunities: '',
        Other: '',
      },
    },
  };
  let hasKey = false;
  let settingsLoaded = false;

  const verdictMap = new Map(); // id -> { allow: boolean, topic: string, isAd?: boolean }
  const inflightSet = new Set();
  const pendingDomUpdates = new Map(); // element -> { id, state, topic, isAd }
  let rafScheduled = false;
  let cardPosRaf = false;
  let activeSearchBox = null;
  let activeSearchHeader = null;
  let searchBoxResizeObserver = null;
  let observedSearchBox = null;
  let scanTimer = null;
  let statsTimer = null;
  let lastHref = location.href;

  function isSiteEnabled() {
    return settings.sites?.x !== false;
  }

  function applyRootFlags() {
    const active = isSiteEnabled();
    root.dataset.xfBlockAds = active && settings.blockAds ? '1' : '0';
    root.dataset.xfHideDistractions = active && settings.hideDistractions ? '1' : '0';
    root.dataset.xfBlockVideoReels = active && settings.blockVideoReels !== false ? '1' : '0';
    root.dataset.xfPeek = settings.peekHidden ? '1' : '0';
  }

  function getDisplayTopics() {
    const keys = Object.keys(settings.rubric?.topics || {});
    const filtered = keys.filter((k) => k.toLowerCase() !== 'other');
    return filtered.length > 0 ? filtered : ['AI', 'Research', 'Science', 'Tech'];
  }

  function computeStats() {
    let kept = 0;
    let hidden = 0;
    let ads = 0;
    const topics = getDisplayTopics();
    const topicCounts = {};
    for (const t of topics) topicCounts[t] = 0;

    verdictMap.forEach((v) => {
      if (v.isAd) {
        ads++;
      } else if (v.allow) {
        kept++;
        if (v.topic) {
          const match = topics.find((t) => t.toLowerCase() === v.topic.toLowerCase());
          if (match) topicCounts[match] = (topicCounts[match] || 0) + 1;
        }
      } else {
        hidden++;
      }
    });

    return {
      platform: 'x',
      kept,
      hidden,
      ads,
      pending: inflightSet.size,
      topicCounts,
    };
  }

  function scheduleStatsSync() {
    if (statsTimer) return;
    statsTimer = setTimeout(async () => {
      statsTimer = null;
      const stats = computeStats();
      updateXSidebar(stats);
      try {
        await chrome.runtime.sendMessage({ type: 'UPDATE_TAB_STATS', stats });
      } catch {
        // Extension context reloaded or unavailable
      }
    }, 180);
  }

  // Batch DOM mutations via requestAnimationFrame to avoid main-thread stalls
  function queueDomUpdate(target, id, state, topic, isAd = false) {
    pendingDomUpdates.set(target, { id, state, topic, isAd });
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(flushDomUpdates);
  }

  async function flushDomUpdates() {
    rafScheduled = false;
    const entries = Array.from(pendingDomUpdates.entries());
    pendingDomUpdates.clear();

    const BATCH_SIZE = 20;
    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
      const slice = entries.slice(i, i + BATCH_SIZE);
      for (const [target, info] of slice) {
        if (!target || !target.isConnected) continue;
        applyDomStateNow(target, info.id, info.state, info.topic, info.isAd);
      }
      if (i + BATCH_SIZE < entries.length && globalThis.scheduler?.yield) {
        await globalThis.scheduler.yield();
      }
    }
  }

  function applyDomStateNow(target, id, state, topic, isAd) {
    const badgeMode =
      settings.peekHidden && state === 'hidden' && !isAd
        ? `hidden:${topic || 'Filtered'}`
        : settings.rubric?.showTopicBadge && state === 'allowed' && topic
          ? `allowed:${topic}`
          : '';

    if (
      target.dataset.xfId === id &&
      target.dataset.xfState === state &&
      target.dataset.xfAd === (isAd ? '1' : '0') &&
      target.dataset.xfBadge === badgeMode
    ) {
      return;
    }

    target.dataset.xfId = id;
    target.dataset.xfState = state;
    target.dataset.xfAd = isAd ? '1' : '0';
    target.dataset.xfBadge = badgeMode;

    target.classList.toggle('xf-pending', state === 'pending');
    target.classList.toggle('xf-allowed', state === 'allowed');
    target.classList.toggle('xf-hidden', state === 'hidden');
    target.classList.toggle('xf-ad', Boolean(isAd));

    const existingBadge = target.querySelector(':scope > .xf-badge');
    if (badgeMode) {
      const badge = existingBadge || document.createElement('div');
      const isHiddenBadge = badgeMode.startsWith('hidden:');
      const label = badgeMode.slice(badgeMode.indexOf(':') + 1);
      badge.className = isHiddenBadge ? 'xf-badge xf-badge-hidden' : 'xf-badge';
      badge.textContent = isHiddenBadge ? `HIDDEN · ${label}` : `SIGNAL · ${label}`;
      if (!existingBadge) {
        target.insertBefore(badge, target.firstChild);
      }
    } else if (existingBadge) {
      existingBadge.remove();
    }
  }

  function syncCardTheme(card) {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/\d+/g);
      if (!m || m.length < 3) return;
      const r = Number(m[0]);
      const g = Number(m[1]);
      const b = Number(m[2]);
      if (r < 12 && g < 12 && b < 12) {
        card.style.setProperty('--xf-bg', '#000000');
        card.style.setProperty('--xf-border', '#2f3336');
        card.style.setProperty('--xf-fg', '#e7e9ea');
        card.style.setProperty('--xf-muted', '#71767b');
      } else if (r < 45 && g < 55 && b < 70) {
        card.style.setProperty('--xf-bg', '#15202b');
        card.style.setProperty('--xf-border', '#38444d');
        card.style.setProperty('--xf-fg', '#f7f9f9');
        card.style.setProperty('--xf-muted', '#8b98a5');
      } else {
        card.style.setProperty('--xf-bg', '#ffffff');
        card.style.setProperty('--xf-border', '#eff3f4');
        card.style.setProperty('--xf-fg', '#0f1419');
        card.style.setProperty('--xf-muted', '#536471');
      }
    } catch {
      // Ignore theme read failures
    }
  }

  function isTransparentColor(color) {
    if (!color || color === 'transparent') return true;
    if (/\/\s*0(?:\.0+)?\s*\)$/.test(color)) return true;
    const m = color.match(/^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/i);
    return Boolean(m && Number(m[1]) === 0);
  }

  function findSearchPill(searchEl, sidebar) {
    const inputEl = searchEl.matches('input')
      ? searchEl
      : searchEl.querySelector(
          'input[data-testid="SearchBox_Search_Input"], input[placeholder*="Search" i], input[aria-label*="Search" i], input[type="search"], input'
        ) || searchEl;

    const bodyBg = getComputedStyle(document.body).backgroundColor || '';
    let bestPill = null;
    let bestRect = null;
    let cur = inputEl;

    while (cur && cur !== sidebar && cur !== document.body) {
      const rect = cur.getBoundingClientRect();
      if (rect.height > 64) break;

      if (rect.width >= 120 && rect.height >= 24) {
        const cs = getComputedStyle(cur);
        const radius = Math.max(
          parseFloat(cs.borderTopLeftRadius) || 0,
          parseFloat(cs.borderTopRightRadius) || 0,
          parseFloat(cs.borderBottomLeftRadius) || 0,
          parseFloat(cs.borderBottomRightRadius) || 0
        );
        const hasDistinctBg = !isTransparentColor(cs.backgroundColor) && cs.backgroundColor !== bodyBg;
        const hasBoxBorder =
          (parseFloat(cs.borderLeftWidth) || 0) > 0 &&
          (parseFloat(cs.borderRightWidth) || 0) > 0 &&
          cs.borderLeftStyle !== 'none' &&
          cs.borderRightStyle !== 'none' &&
          !isTransparentColor(cs.borderLeftColor) &&
          !isTransparentColor(cs.borderRightColor);
        const hasRing =
          Boolean(cs.boxShadow && cs.boxShadow !== 'none') ||
          ((parseFloat(cs.outlineWidth) || 0) > 0 && cs.outlineStyle !== 'none');

        if (radius >= 6 && (hasDistinctBg || hasBoxBorder || hasRing)) {
          if (!bestPill || bestPill === inputEl || Math.abs(rect.width - bestRect.width) <= 12) {
            bestPill = cur;
            bestRect = rect;
          }
        }
      }

      cur = cur.parentElement;
    }

    if (bestPill) return bestPill;

    const form = searchEl.closest('form[role="search"]');
    if (form) {
      const formRect = form.getBoundingClientRect();
      if (formRect.width >= 120 && formRect.height > 0 && formRect.height <= 64) {
        return form;
      }
    }
    return inputEl;
  }

  function observeSearchBox(el) {
    if (observedSearchBox === el) return;
    if (searchBoxResizeObserver) {
      searchBoxResizeObserver.disconnect();
    }
    observedSearchBox = el || null;
    if (el && typeof ResizeObserver === 'function') {
      if (!searchBoxResizeObserver) {
        searchBoxResizeObserver = new ResizeObserver(() => scheduleCardPosition());
      }
      searchBoxResizeObserver.observe(el);
    }
  }

  function positionFocusCard() {
    const card = document.getElementById('xf-focus-card');
    if (!card) return;
    if (!activeSearchBox || !activeSearchBox.isConnected) {
      card.style.display = 'none';
      return;
    }
    const rect = activeSearchBox.getBoundingClientRect();
    if (rect.width < 120 || rect.height <= 0 || rect.left < window.innerWidth * 0.45) {
      card.style.display = 'none';
      return;
    }
    let minTop = rect.bottom + 16;
    if (activeSearchHeader && activeSearchHeader.isConnected) {
      const headerRect = activeSearchHeader.getBoundingClientRect();
      if (headerRect.height > 0 && headerRect.height <= 72) {
        minTop = Math.max(minTop, headerRect.bottom + 12);
      }
    }
    const top = Math.max(16, Math.round(minTop));
    const left = Math.round(rect.left * 2) / 2;
    const width = Math.round(rect.width * 2) / 2;
    card.style.display = 'block';
    card.style.top = `${top}px`;
    card.style.left = `${left}px`;
    card.style.width = `${width}px`;
  }

  function scheduleCardPosition() {
    if (cardPosRaf) return;
    cardPosRaf = true;
    requestAnimationFrame(() => {
      cardPosRaf = false;
      positionFocusCard();
    });
  }

  function updateXSidebar(statsOverride) {
    const existingCard = document.getElementById('xf-focus-card');
    const siteOn = isSiteEnabled();
    if (!siteOn || !settings.hideDistractions) {
      document.querySelectorAll('.xf-sidebar-hidden').forEach((el) => {
        el.classList.remove('xf-sidebar-hidden');
      });
    }
    if (!siteOn || !settings.showFocusCard) {
      activeSearchBox = null;
      activeSearchHeader = null;
      observeSearchBox(null);
      if (existingCard) existingCard.remove();
      return;
    }

    let sidebar = document.querySelector('[data-testid="sidebarColumn"]');
    let searchEl = sidebar
      ? sidebar.querySelector(
          'form[role="search"], input[data-testid="SearchBox_Search_Input"], input[placeholder*="Search" i], input[aria-label*="Search" i], input[type="search"]'
        )
      : null;

    if (!searchEl) {
      const inputs = Array.from(
        document.querySelectorAll(
          'form[role="search"], input[data-testid="SearchBox_Search_Input"], input[placeholder*="Search" i], input[aria-label*="Search" i], input[type="search"]'
        )
      );
      for (const inp of inputs) {
        const rect = inp.getBoundingClientRect();
        if (rect.width > 120 && rect.left > window.innerWidth * 0.5) {
          searchEl = inp;
          break;
        }
      }
      if (!sidebar && searchEl) {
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

    if (!sidebar || !searchEl) {
      activeSearchBox = null;
      activeSearchHeader = null;
      observeSearchBox(null);
      if (existingCard) existingCard.style.display = 'none';
      return;
    }

    const searchPill = findSearchPill(searchEl, sidebar);
    let searchHeader = searchEl.closest('form[role="search"]') || searchPill;
    while (searchHeader.parentElement && searchHeader.parentElement !== sidebar) {
      const parentRect = searchHeader.parentElement.getBoundingClientRect();
      if (parentRect.height > 72) break;
      searchHeader = searchHeader.parentElement;
    }

    activeSearchBox = searchPill;
    activeSearchHeader = searchHeader;
    observeSearchBox(searchPill);

    // Hide distracting sibling sidebar modules while keeping Search intact
    let cur = searchHeader;
    while (cur && cur.parentElement && cur !== sidebar) {
      const parent = cur.parentElement;
      const siblings = Array.from(parent.children);
      if (siblings.length > 1 && settings.hideDistractions) {
        for (const sib of siblings) {
          if (sib === cur || sib.id === 'xf-focus-card' || sib.contains(searchEl)) continue;
          sib.classList.add('xf-sidebar-hidden');
        }
      }
      cur = parent;
    }

    let card = existingCard;
    if (!card) {
      card = document.createElement('div');
      card.id = 'xf-focus-card';
    }
    if (card.parentElement !== document.body) {
      document.body.insertBefore(card, document.body.firstChild);
    }

    positionFocusCard();
    syncCardTheme(card);

    const stats = statsOverride || computeStats();
    const topics = getDisplayTopics();
    const onSkippedRoute = isSkippedRoute();
    const statusText = !settings.enabled
      ? 'Paused'
      : settingsLoaded && !hasKey
        ? 'No API key'
        : onSkippedRoute
          ? 'Feed only'
          : settings.peekHidden
            ? 'Peeking'
            : stats.pending > 0
              ? `Scanning ${stats.pending}…`
              : 'Active';
    const pillClass = !settings.enabled || onSkippedRoute
      ? 'xf-pill xf-pill-muted'
      : (settingsLoaded && !hasKey) || settings.peekHidden
        ? 'xf-pill xf-pill-warn'
        : 'xf-pill';

    const footText =
      settingsLoaded && !hasKey
        ? 'Ads blocked. Click the extension icon → Settings to add an API key.'
        : onSkippedRoute
          ? `AI filter runs on Home feed only · ${stats.ads} Ads Blocked`
          : `${stats.kept} Kept · ${stats.hidden} Filtered · ${stats.ads} Ads Blocked`;

    const signature = JSON.stringify({
      statusText,
      footText,
      topics,
      counts: topics.map((t) => stats.topicCounts[t] || 0),
    });

    if (card.dataset.xfSig === signature) return;
    card.dataset.xfSig = signature;

    card.textContent = '';

    const header = document.createElement('div');
    header.className = 'xf-card-header';

    const title = document.createElement('div');
    title.className = 'xf-card-title';
    title.textContent = 'Signal Filter';

    const pill = document.createElement('span');
    pill.className = pillClass;
    pill.textContent = statusText;

    header.append(title, pill);

    const list = document.createElement('div');
    list.className = 'xf-topic-list';

    for (const topic of topics) {
      const row = document.createElement('div');
      row.className = 'xf-topic-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'xf-topic-name';
      nameEl.textContent = topic;

      const n = stats.topicCounts[topic] || 0;
      const countEl = document.createElement('span');
      countEl.className = 'xf-topic-count';
      countEl.textContent = n === 1 ? '1 post' : `${n} posts`;

      row.append(nameEl, countEl);
      list.appendChild(row);
    }

    const foot = document.createElement('div');
    foot.className = 'xf-card-foot';
    foot.textContent = footText;

    card.append(header, list, foot);
  }

  function isHomeFeedRoute() {
    const p = (location.pathname || '/').replace(/\/+$/, '') || '/';
    return p === '/' || p === '/home';
  }

  function isSkippedRoute() {
    if (settings.filterHomeFeedOnly !== false) {
      return !isHomeFeedRoute();
    }
    const p = location.pathname || '/';
    return /\/status\/\d+/.test(p) || p.startsWith('/search');
  }

  function isAdElement(el, rawText) {
    // Never check [data-testid="placementTracking"] — X uses it to wrap organic video players!
    if (el.querySelector('a[href*="twclid="], [data-testid="promotedIndicator"]')) {
      return true;
    }
    if (/\bad from\s+\S+/i.test(rawText)) {
      return true;
    }
    const leaves = el.querySelectorAll('span, div, a, p');
    for (const node of leaves) {
      if (node.children.length > 0) continue;
      if (node.closest('[data-testid="tweetText"]')) continue;
      const t = (node.textContent || '').trim();
      if (!t || t.length > 60) continue;
      const low = t.toLowerCase();
      if (low === 'ad' || low === 'promoted' || low === 'sponsored' || low.startsWith('ad from ')) {
        return true;
      }
    }
    const hasAnalytics = Boolean(el.querySelector('a[href*="/status/"][href$="/analytics"]'));
    if (hasAnalytics) {
      const links = Array.from(el.querySelectorAll('a[href*="/status/"]'));
      const hasPlainStatusLink = links.some((a) =>
        /\/status\/\d+$/.test(a.getAttribute('href') || '')
      );
      if (!hasPlainStatusLink) return true;
    }
    return false;
  }

  function isInXVideoViewer() {
    if (settings.blockVideoReels === false) return false;
    const p = location.pathname || '';
    if (
      p.includes('/mediaviewer') ||
      /\/video\/\d+/.test(p) ||
      p.startsWith('/i/immersive_media_viewer') ||
      p.startsWith('/i/videos')
    ) {
      return true;
    }
    return Boolean(
      document.querySelector(
        '[role="dialog"] video, [aria-modal="true"] video, [data-testid*="immersive"] video, [class*="snap-y"] video'
      )
    );
  }

  function isInsideRepliesScrollArea(target) {
    if (!target || typeof target.closest !== 'function') return false;
    return Boolean(
      target.closest(
        '[aria-label*="Timeline: Conversation" i], [aria-label*="Replies" i], [data-testid="reply"]'
      )
    );
  }

  function lockXVideoReels() {
    if (settings.blockVideoReels === false) {
      document.querySelectorAll('.xf-reel-locked').forEach((el) => {
        el.classList.remove('xf-reel-locked');
      });
      document.querySelectorAll('.xf-reel-slide-blocked').forEach((el) => {
        el.classList.remove('xf-reel-slide-blocked');
      });
      return;
    }
    if (!isInXVideoViewer()) return;

    const scrollers = document.querySelectorAll(
      '[class*="snap-y"], [data-testid*="immersive"]'
    );
    scrollers.forEach((el) => {
      if (!el.querySelector('video')) return;
      if (!el.classList.contains('xf-reel-locked')) {
        el.classList.add('xf-reel-locked');
      }
      if (el.scrollTop !== 0) {
        el.scrollTop = 0;
      }
      if (el.matches('[class*="snap-y"]')) {
        const slides = Array.from(el.children);
        slides.forEach((slide, idx) => {
          slide.classList.toggle('xf-reel-slide-blocked', idx > 0);
        });
      }
    });
  }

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

    if (isSiteEnabled() && settings.blockAds && isAdElement(articleEl, rawText)) {
      const adId = canonicalId || `x:ad:${rawText.slice(0, 48)}`;
      if (!verdictMap.has(adId)) {
        verdictMap.set(adId, { allow: false, topic: 'Ad', isAd: true });
      }
      queueDomUpdate(rowTarget, adId, 'hidden', 'Ad', true);
      return { handled: true };
    }

    if (!canonicalId) return null;

    // Never blur or hide when paused, site disabled, missing API key, or on skipped routes (threads / search)
    if (!isSiteEnabled() || !settings.enabled || (settingsLoaded && !hasKey) || isSkippedRoute()) {
      queueDomUpdate(rowTarget, canonicalId, 'allowed', '', false);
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

  function applyVerdictsList(verdicts) {
    if (!Array.isArray(verdicts) || verdicts.length === 0) return;
    for (const item of verdicts) {
      if (!item || !item.id) continue;
      verdictMap.set(item.id, {
        allow: Boolean(item.allow),
        topic: item.topic || '',
        isAd: false,
      });
      inflightSet.delete(item.id);
      try {
        const nodes = document.querySelectorAll(`[data-xf-id="${CSS.escape(item.id)}"]`);
        nodes.forEach((el) => {
          queueDomUpdate(el, item.id, item.allow ? 'allowed' : 'hidden', item.topic || '', false);
        });
      } catch {
        // Ignore invalid selector edge cases
      }
    }
    scheduleStatsSync();
  }

  async function dispatchBatch(batch) {
    if (!batch.length) return;
    for (let i = 0; i < batch.length; i += 12) {
      const slice = batch.slice(i, i + 12);
      try {
        const resp = await chrome.runtime.sendMessage({
          type: 'CLASSIFY_BATCH',
          items: slice,
        });
        if (!resp || !resp.ok) {
          for (const it of slice) inflightSet.delete(it.id);
          continue;
        }
        if (resp.disabled || resp.missingKey) {
          hasKey = !resp.missingKey;
          settingsLoaded = true;
          for (const it of slice) {
            inflightSet.delete(it.id);
            const nodes = document.querySelectorAll(`[data-xf-id="${CSS.escape(it.id)}"]`);
            nodes.forEach((el) => queueDomUpdate(el, it.id, 'allowed', '', false));
          }
          scheduleStatsSync();
          continue;
        }
        if (Array.isArray(resp.verdicts) && resp.verdicts.length > 0) {
          applyVerdictsList(resp.verdicts);
        }
      } catch {
        for (const it of slice) inflightSet.delete(it.id);
      }
    }
  }

  function scanFeed() {
    applyRootFlags();
    updateXSidebar();
    lockXVideoReels();

    const cards = findXTopLevelArticles();
    const batch = [];
    let statsChanged = false;

    for (const el of cards) {
      const res = extractXCard(el);
      if (!res) continue;
      if (res.handled) {
        statsChanged = true;
        continue;
      }

      const id = res.item.id;
      if (verdictMap.has(id)) {
        const v = verdictMap.get(id);
        queueDomUpdate(res.target, id, v.allow ? 'allowed' : 'hidden', v.topic || '', Boolean(v.isAd));
      } else {
        queueDomUpdate(res.target, id, 'pending', '', false);
        if (!inflightSet.has(id)) {
          inflightSet.add(id);
          batch.push(res.item);
        }
      }
    }

    if (batch.length > 0) {
      scheduleStatsSync();
      dispatchBatch(batch);
    } else if (statsChanged) {
      scheduleStatsSync();
    }
  }

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanFeed();
    }, 140);
  }

  function rehydrateVisibleCards() {
    document.querySelectorAll('[data-xf-id]').forEach((el) => {
      const id = el.dataset.xfId;
      if (!id) return;
      const isAd = el.dataset.xfAd === '1';
      if (isAd) {
        queueDomUpdate(el, id, isSiteEnabled() && settings.blockAds ? 'hidden' : 'allowed', 'Ad', isAd);
        return;
      }
      if (!isSiteEnabled() || !settings.enabled || (settingsLoaded && !hasKey) || isSkippedRoute()) {
        queueDomUpdate(el, id, 'allowed', '', false);
        return;
      }
      const v = verdictMap.get(id);
      if (v) {
        queueDomUpdate(el, id, v.allow ? 'allowed' : 'hidden', v.topic || '', false);
      }
    });
    scheduleScan();
    scheduleStatsSync();
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'VERDICTS') {
      applyVerdictsList(message.verdicts);
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === 'SETTINGS_UPDATED') {
      settings = message.settings || settings;
      hasKey = Boolean(message.hasKey);
      settingsLoaded = true;
      if (message.cacheCleared) {
        verdictMap.clear();
        inflightSet.clear();
      }
      applyRootFlags();
      rehydrateVisibleCards();
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === 'CACHE_CLEARED') {
      verdictMap.clear();
      inflightSet.clear();
      scheduleScan();
      scheduleStatsSync();
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === 'GET_PAGE_STATS') {
      sendResponse({ ok: true, stats: computeStats() });
      return false;
    }

    return false;
  });

  async function init() {
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
      if (resp?.ok && resp.settings) {
        settings = resp.settings;
        hasKey = Boolean(resp.hasKey);
      }
    } catch {
      // Fallback to defaults
    } finally {
      settingsLoaded = true;
      applyRootFlags();
    }

    const startObserver = () => {
      const target = document.body || document.documentElement;
      if (!target) {
        setTimeout(startObserver, 50);
        return;
      }
      const observer = new MutationObserver((mutations) => {
        if (location.href !== lastHref) {
          lastHref = location.href;
          rehydrateVisibleCards();
          return;
        }
        for (const m of mutations) {
          if (m.addedNodes && m.addedNodes.length > 0) {
            scheduleScan();
            return;
          }
        }
      });
      observer.observe(target, { childList: true, subtree: true });
      scanFeed();
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startObserver, { once: true });
    } else {
      startObserver();
    }

    window.addEventListener('popstate', () => {
      lastHref = location.href;
      rehydrateVisibleCards();
    });

    window.addEventListener('scroll', scheduleCardPosition, { passive: true });
    window.addEventListener('resize', scheduleCardPosition, { passive: true });

    // Block vertical wheel / touch swipe / arrow-key scrolling to next videos inside X's video viewer,
    // while keeping the opened video playable and replies sidebar scrollable.
    let touchStartX = 0;
    let touchStartY = 0;
    document.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches && e.touches.length === 1) {
          touchStartX = e.touches[0].clientX;
          touchStartY = e.touches[0].clientY;
        }
      },
      { passive: true, capture: true }
    );

    document.addEventListener(
      'touchmove',
      (e) => {
        if (!isInXVideoViewer() || !e.touches || e.touches.length !== 1) return;
        if (isInsideRepliesScrollArea(e.target)) return;
        const dx = Math.abs(e.touches[0].clientX - touchStartX);
        const dy = Math.abs(e.touches[0].clientY - touchStartY);
        if (dy > dx && dy > 6) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      { passive: false, capture: true }
    );

    document.addEventListener(
      'wheel',
      (e) => {
        if (!isInXVideoViewer()) return;
        if (isInsideRepliesScrollArea(e.target)) return;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      { passive: false, capture: true }
    );

    document.addEventListener(
      'keydown',
      (e) => {
        if (!isInXVideoViewer()) return;
        const tag = e.target?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
        if (isInsideRepliesScrollArea(e.target)) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'PageDown' || e.key === 'PageUp') {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      { capture: true }
    );
  }

  init();
})();
