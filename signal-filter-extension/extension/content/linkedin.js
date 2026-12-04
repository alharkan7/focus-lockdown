(() => {
  if (window.__linkedinSignalFilterInstalled) return;
  window.__linkedinSignalFilterInstalled = true;

  const root = document.documentElement;
  root.dataset.sfLiBlockAds = '1';
  root.dataset.sfLiHideChrome = '1';
  root.dataset.sfLiHideDistractions = '1';
  root.dataset.sfLiPeek = '0';

  let settings = {
    enabled: true,
    blockAds: true,
    hideDistractions: true,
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
  let scanTimer = null;
  let statsTimer = null;
  let lastHref = location.href;

  function isSiteEnabled() {
    return settings.sites?.linkedin !== false;
  }

  function isLinkedInHomeFeedRoute() {
    const p = (location.pathname || '/').replace(/\/+$/, '') || '/';
    return p === '/' || p === '/feed';
  }

  function isProtectedRoute() {
    const p = location.pathname || '/';
    return (
      p.startsWith('/jobs') ||
      p.startsWith('/messaging') ||
      p.startsWith('/notifications') ||
      p.startsWith('/mynetwork') ||
      p.startsWith('/learning') ||
      p.startsWith('/sales') ||
      p.startsWith('/talent')
    );
  }

  function isSkippedAiRoute() {
    if (isProtectedRoute()) return true;
    if (settings.filterHomeFeedOnly !== false) {
      return !isLinkedInHomeFeedRoute();
    }
    const p = location.pathname || '/';
    return p.startsWith('/feed/update') || p.startsWith('/posts/') || p.startsWith('/search');
  }

  function applyRootFlags() {
    const siteOn = isSiteEnabled();
    const allowAds = siteOn && !location.pathname.startsWith('/jobs');
    root.dataset.sfLiBlockAds = allowAds && settings.blockAds ? '1' : '0';
    root.dataset.sfLiHideChrome = siteOn && settings.hideDistractions ? '1' : '0';
    root.dataset.sfLiHideDistractions =
      siteOn && !isProtectedRoute() && settings.hideDistractions && isLinkedInHomeFeedRoute()
        ? '1'
        : '0';
    root.dataset.sfLiPeek = settings.peekHidden ? '1' : '0';
  }

  function getDisplayTopics() {
    const keys = Object.keys(settings.rubric?.topics || {});
    const filtered = keys.filter((k) => k.toLowerCase() !== 'other');
    return filtered.length > 0 ? filtered : ['AI', 'Opportunities', 'Research', 'Science', 'Startups', 'Tech'];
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
      platform: 'linkedin',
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
      updateLinkedInSidebar(stats);
      try {
        await chrome.runtime.sendMessage({ type: 'UPDATE_TAB_STATS', stats });
      } catch {
        // Extension context reloaded or unavailable
      }
    }, 180);
  }

  // Batch DOM updates on requestAnimationFrame to avoid blocking LinkedIn's main thread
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
      target.dataset.sfId === id &&
      target.dataset.sfState === state &&
      target.dataset.sfAd === (isAd ? '1' : '0') &&
      target.dataset.sfBadge === badgeMode
    ) {
      return;
    }

    target.dataset.sfId = id;
    target.dataset.sfState = state;
    target.dataset.sfAd = isAd ? '1' : '0';
    target.dataset.sfBadge = badgeMode;

    target.classList.toggle('sf-li-pending', state === 'pending');
    target.classList.toggle('sf-li-allowed', state === 'allowed');
    target.classList.toggle('sf-li-hidden', state === 'hidden');
    target.classList.toggle('sf-li-ad', Boolean(isAd));

    const existingBadge = target.querySelector(':scope > .sf-li-badge');
    if (badgeMode) {
      const badge = existingBadge || document.createElement('div');
      const isHiddenBadge = badgeMode.startsWith('hidden:');
      const label = badgeMode.slice(badgeMode.indexOf(':') + 1);
      badge.className = isHiddenBadge ? 'sf-li-badge sf-li-badge-hidden' : 'sf-li-badge';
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
      const bg =
        getComputedStyle(document.body).backgroundColor ||
        getComputedStyle(document.documentElement).backgroundColor ||
        '';
      const m = bg.match(/\d+/g);
      let isDark = document.documentElement.classList.contains('theme--dark');
      if (m && m.length >= 3) {
        const lum = 0.2126 * Number(m[0]) + 0.7152 * Number(m[1]) + 0.0722 * Number(m[2]);
        isDark = lum < 90;
      }

      if (isDark) {
        card.style.setProperty('--sf-bg', '#1b1f23');
        card.style.setProperty('--sf-border', 'rgba(255, 255, 255, 0.12)');
        card.style.setProperty('--sf-fg', 'rgba(255, 255, 255, 0.92)');
        card.style.setProperty('--sf-muted', 'rgba(255, 255, 255, 0.62)');
        card.style.setProperty('--sf-accent', '#70b5f9');
        card.style.setProperty('--sf-accent-bg', 'rgba(112, 181, 249, 0.16)');
      } else {
        card.style.setProperty('--sf-bg', '#ffffff');
        card.style.setProperty('--sf-border', 'rgba(0, 0, 0, 0.08)');
        card.style.setProperty('--sf-fg', 'rgba(0, 0, 0, 0.9)');
        card.style.setProperty('--sf-muted', 'rgba(0, 0, 0, 0.6)');
        card.style.setProperty('--sf-accent', '#0a66c2');
        card.style.setProperty('--sf-accent-bg', 'rgba(10, 102, 194, 0.12)');
      }
    } catch {
      // Ignore theme read failures
    }
  }

  function findRightSidebar() {
    const direct = document.querySelector('aside.scaffold-layout__aside');
    if (direct) {
      const r = direct.getBoundingClientRect();
      if (r.width >= 180) return direct;
    }

    const candidates = Array.from(
      document.querySelectorAll('aside, [role="complementary"], [data-testid*="aside" i]')
    );
    let best = null;
    let bestLeft = -1;
    for (const el of candidates) {
      if (el.id === 'sf-li-focus-card') continue;
      const r = el.getBoundingClientRect();
      if (r.width >= 200 && r.width <= 420 && r.left > window.innerWidth * 0.55) {
        if (r.left > bestLeft) {
          bestLeft = r.left;
          best = el;
        }
      }
    }
    return best;
  }

  function updateLinkedInSidebar(statsOverride) {
    const existingCard = document.getElementById('sf-li-focus-card');
    const siteOn = isSiteEnabled();
    const onHome = isLinkedInHomeFeedRoute();

    if (!siteOn || !settings.hideDistractions || !onHome) {
      document.querySelectorAll('.sf-li-sidebar-hidden').forEach((el) => {
        el.classList.remove('sf-li-sidebar-hidden');
      });
    }

    if (!siteOn || !settings.showFocusCard || !onHome) {
      if (existingCard) existingCard.remove();
      return;
    }

    const sidebar = findRightSidebar();
    if (!sidebar) {
      if (existingCard) existingCard.style.display = 'none';
      return;
    }

    if (settings.hideDistractions) {
      Array.from(sidebar.children).forEach((child) => {
        if (child.id === 'sf-li-focus-card') return;
        child.classList.add('sf-li-sidebar-hidden');
      });
    }

    let card = existingCard;
    if (!card) {
      card = document.createElement('section');
      card.id = 'sf-li-focus-card';
      card.setAttribute('aria-label', 'Signal Filter status');
    }
    card.classList.remove('sf-li-fixed');
    card.style.display = 'block';

    if (card.parentElement !== sidebar) {
      sidebar.insertBefore(card, sidebar.firstChild);
    }

    syncCardTheme(card);

    const stats = statsOverride || computeStats();
    const topics = getDisplayTopics();
    const onSkippedRoute = isSkippedAiRoute();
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
      ? 'sf-pill sf-pill-muted'
      : (settingsLoaded && !hasKey) || settings.peekHidden
        ? 'sf-pill sf-pill-warn'
        : 'sf-pill';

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

    if (card.dataset.sfSig === signature) return;
    card.dataset.sfSig = signature;

    card.textContent = '';

    const header = document.createElement('div');
    header.className = 'sf-card-header';

    const title = document.createElement('div');
    title.className = 'sf-card-title';
    title.textContent = 'Signal Filter';

    const pill = document.createElement('span');
    pill.className = pillClass;
    pill.textContent = statusText;

    header.append(title, pill);

    const list = document.createElement('div');
    list.className = 'sf-topic-list';

    for (const topic of topics) {
      const row = document.createElement('div');
      row.className = 'sf-topic-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'sf-topic-name';
      nameEl.textContent = topic;

      const n = stats.topicCounts[topic] || 0;
      const countEl = document.createElement('span');
      countEl.className = 'sf-topic-count';
      countEl.textContent = n === 1 ? '1 post' : `${n} posts`;

      row.append(nameEl, countEl);
      list.appendChild(row);
    }

    const foot = document.createElement('div');
    foot.className = 'sf-card-foot';
    foot.textContent = footText;

    card.append(header, list, foot);
  }

  function hashText(str) {
    let h1 = 0xdeadbeef ^ str.length;
    let h2 = 0x41c6ce57 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
  }

  function isComposerOrNonPost(el) {
    if (!el) return true;
    if (el.id === 'sf-li-focus-card') return true;
    if (el.closest('aside, nav, header, footer, [role="complementary"], [role="dialog"], [aria-modal="true"]')) {
      return true;
    }
    if (
      el.matches('.share-box-feed-entry__closed-share-box, [data-view-name*="share-box"]') ||
      el.querySelector('.share-box-feed-entry__trigger, [data-view-name*="share-box"]')
    ) {
      return true;
    }
    if (el.closest('.comments-comments-list, .comments-comment-item, [data-view-name*="comment-item"]')) {
      return true;
    }
    return false;
  }

  function getCardHideTarget(card) {
    if (!card) return card;
    const listItem = card.closest('[role="listitem"]');
    if (listItem && !isComposerOrNonPost(listItem)) {
      const nestedUpdates = listItem.querySelectorAll(
        '[data-urn^="urn:li:activity:"], [data-urn^="urn:li:ugcPost:"], [data-view-name="feed-full-update"]'
      );
      if (nestedUpdates.length <= 1) return listItem;
    }
    const dataIdWrapper = card.closest('div[data-id^="urn:li:"]');
    if (dataIdWrapper && !isComposerOrNonPost(dataIdWrapper)) {
      return dataIdWrapper;
    }
    const scrollContainer = card.closest('.scaffold-finite-scroll__content');
    if (scrollContainer) {
      let cur = card;
      while (cur.parentElement && cur.parentElement !== scrollContainer) {
        cur = cur.parentElement;
      }
      if (cur.parentElement === scrollContainer && !isComposerOrNonPost(cur)) {
        const innerCards = cur.querySelectorAll('.feed-shared-update-v2, [data-view-name="feed-full-update"]');
        if (innerCards.length <= 1) return cur;
      }
    }
    return card;
  }

  function findLinkedInPostCards() {
    const main =
      document.querySelector('main, [role="main"], .scaffold-layout__main') || document.body;
    if (!main) return [];

    const raw = [];
    const seen = new Set();
    const addCandidate = (el) => {
      if (!el || seen.has(el) || isComposerOrNonPost(el)) return;
      seen.add(el);
      raw.push(el);
    };

    // 1. Classic LinkedIn Ember feed cards & URN-tagged updates
    main
      .querySelectorAll(
        '[data-urn^="urn:li:activity:"], [data-urn^="urn:li:ugcPost:"], [data-urn^="urn:li:aggregate:"], [data-id^="urn:li:activity:"], [data-id^="urn:li:ugcPost:"], .feed-shared-update-v2'
      )
      .forEach(addCandidate);

    // 2. Newer 2025/2026 LinkedIn React/SDUI feed cards
    main.querySelectorAll('[data-view-name="feed-full-update"]').forEach(addCandidate);

    // 3. Fallback SDUI listitems inside feed lists (must look like an actual post card)
    if (raw.length === 0) {
      main.querySelectorAll('div[role="listitem"][componentkey], div[role="listitem"]').forEach((el) => {
        if (isComposerOrNonPost(el)) return;
        const hasActionOrLink = Boolean(
          el.querySelector(
            'button[aria-label*="Like" i], button[aria-label*="React" i], button[aria-label*="Comment" i], a[href*="/in/"], a[href*="/company/"], a[href*="/feed/update/"]'
          )
        );
        if (hasActionOrLink) addCandidate(el);
      });
    }

    // Keep only outermost feed cards (avoid nested reposted cards or comments)
    const topLevel = raw.filter((el) => {
      let p = el.parentElement;
      while (p && p !== main) {
        if (seen.has(p)) return false;
        p = p.parentElement;
      }
      return true;
    });

    // Deduplicate by hide target
    const byTarget = new Map();
    for (const card of topLevel) {
      const target = getCardHideTarget(card);
      if (!byTarget.has(target)) {
        byTarget.set(target, card);
      }
    }
    return Array.from(byTarget.entries()).map(([target, card]) => ({ target, card }));
  }

  function isLinkedInAdOrGame(card) {
    if (
      card.querySelector(
        '[data-ad-banner], .ad-banner-container, iframe[title*="advertisement" i], [data-test-id*="ad-banner"], [data-view-name="games-module"]'
      )
    ) {
      return true;
    }

    // Check leaf labels OUTSIDE post commentary & comment threads so posts saying "I got promoted!" are safe
    const leaves = card.querySelectorAll('span, p, div, a');
    for (const node of leaves) {
      if (node.children.length > 0) continue;
      if (
        node.closest(
          '.feed-shared-update-v2__description, .update-components-text, [data-view-name="feed-commentary"], [data-testid="expandable-text-box"], .comments-comments-list'
        )
      ) {
        continue;
      }
      const t = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!t || t.length > 48) continue;
      const low = t.toLowerCase();
      if (
        low === 'promoted' ||
        low === 'sponsored' ||
        low === 'dipromosikan' ||
        low === 'bersponsor' ||
        low.startsWith('promoted by ') ||
        low.startsWith('sponsored by ') ||
        low === "today's puzzles" ||
        low === 'today’s puzzles'
      ) {
        return true;
      }
    }

    return false;
  }

  function extractLinkedInUrn(card, target) {
    const candidates = [
      card.getAttribute('data-urn'),
      card.getAttribute('data-id'),
      target?.getAttribute('data-urn'),
      target?.getAttribute('data-id'),
    ];
    for (const val of candidates) {
      if (!val) continue;
      const m = val.match(/urn:li:(?:activity|ugcPost|share|aggregate):(\d+)/i);
      if (m) return `li:${m[1]}`;
    }

    const urnEl = card.querySelector('[data-urn*="urn:li:"], [data-id*="urn:li:"]');
    if (urnEl) {
      const val = urnEl.getAttribute('data-urn') || urnEl.getAttribute('data-id') || '';
      const m = val.match(/urn:li:(?:activity|ugcPost|share|aggregate):(\d+)/i);
      if (m) return `li:${m[1]}`;
    }

    const links = card.querySelectorAll('a[href]');
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      const m = href.match(/(?:urn:li:(?:activity|ugcPost):|activity-|ugcPost-)(\d{10,})/i);
      if (m) return `li:${m[1]}`;
    }

    const compKey = card.getAttribute('componentkey') || target?.getAttribute('componentkey') || '';
    if (compKey) {
      const m = compKey.match(/urn:li:(?:activity|ugcPost|share|aggregate):(\d+)/i);
      if (m) return `li:${m[1]}`;
    }

    return null;
  }

  function extractCleanPostText(card) {
    const parts = [];

    // 1. Author name & headline
    const actorTitle = card.querySelector(
      '.update-components-actor__title, .feed-shared-actor__title, [data-view-name="feed-actor"] span[aria-hidden="true"]'
    );
    const actorSub = card.querySelector(
      '.update-components-actor__description, .feed-shared-actor__description'
    );
    const authorName = (actorTitle?.innerText || '').replace(/\s+/g, ' ').trim();
    const authorRole = (actorSub?.innerText || '').replace(/\s+/g, ' ').trim();
    if (authorName) {
      parts.push(authorRole ? `Author: ${authorName} (${authorRole})` : `Author: ${authorName}`);
    }

    // 2. Main commentary text
    const commentaryNodes = card.querySelectorAll(
      '.update-components-text, .feed-shared-update-v2__description, [data-view-name="feed-commentary"], [data-testid="expandable-text-box"]'
    );
    const seenText = new Set();
    commentaryNodes.forEach((node) => {
      if (node.closest('.comments-comments-list, .comments-comment-item')) return;
      const txt = (node.innerText || '').replace(/\s+/g, ' ').trim();
      if (txt && !seenText.has(txt)) {
        seenText.add(txt);
        parts.push(txt);
      }
    });

    // 3. Attached article, job card, document, or shared post title/subtitle
    const attachmentNodes = card.querySelectorAll(
      '.update-components-article__title, .update-components-article__subtitle, .update-components-entity__title, .update-components-entity__subtitle, .feed-shared-mini-update-v2 .update-components-text, .job-card-container__link, .update-components-document__title'
    );
    attachmentNodes.forEach((node) => {
      const txt = (node.innerText || '').replace(/\s+/g, ' ').trim();
      if (txt && !seenText.has(txt)) {
        seenText.add(txt);
        parts.push(txt);
      }
    });

    let combined = parts.join(' | ').replace(/\s+/g, ' ').trim();

    // Fallback for obfuscated SDUI cards where known class selectors aren't present
    if (combined.length < 20) {
      const clone = card.cloneNode(true);
      clone
        .querySelectorAll(
          '.comments-comments-list, .feed-shared-social-action-bar, .social-details-social-counts, button, svg, script, style'
        )
        .forEach((n) => n.remove());
      combined = (clone.innerText || '').replace(/\s+/g, ' ').trim();
    }

    return combined;
  }

  function extractLinkedInCard(entry) {
    const { target, card } = entry;
    const isAd = isLinkedInAdOrGame(card);
    const cleanText = extractCleanPostText(card);

    let canonicalId = extractLinkedInUrn(card, target);
    if (!canonicalId && cleanText.length >= 12) {
      canonicalId = `li:h:${hashText(cleanText.slice(0, 260))}`;
    }

    if (isSiteEnabled() && settings.blockAds && isAd) {
      const adId = canonicalId || `li:ad:${hashText(cleanText.slice(0, 120) || 'ad')}`;
      if (!verdictMap.has(adId)) {
        verdictMap.set(adId, { allow: false, topic: 'Ad', isAd: true });
      }
      queueDomUpdate(target, adId, 'hidden', 'Ad', true);
      return { handled: true };
    }

    if (!canonicalId) return null;

    if (!isSiteEnabled() || !settings.enabled || (settingsLoaded && !hasKey) || isSkippedAiRoute()) {
      queueDomUpdate(target, canonicalId, 'allowed', '', false);
      return { handled: true };
    }

    if (cleanText.length < 8) return null;

    return {
      handled: false,
      target,
      item: {
        id: canonicalId,
        platform: 'linkedin',
        text: cleanText.slice(0, 750),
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
        const nodes = document.querySelectorAll(`[data-sf-id="${CSS.escape(item.id)}"]`);
        nodes.forEach((el) => {
          queueDomUpdate(el, item.id, item.allow ? 'allowed' : 'hidden', item.topic || '', false);
        });
      } catch {
        // Ignore selector edge cases
      }
    }
    scheduleStatsSync();
  }

  async function dispatchBatch(batch) {
    if (!batch.length) return;
    for (let i = 0; i < batch.length; i += 10) {
      const slice = batch.slice(i, i + 10);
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
            const nodes = document.querySelectorAll(`[data-sf-id="${CSS.escape(it.id)}"]`);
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

  function cleanHeaderPremiumOffers() {
    const active = isSiteEnabled() && settings.hideDistractions;
    if (!active) {
      document.querySelectorAll('.sf-li-chrome-hidden').forEach((el) => {
        el.classList.remove('sf-li-chrome-hidden');
      });
      return;
    }

    const headerRoots = document.querySelectorAll('header, .global-nav, [role="banner"]');
    const premiumTextRe =
      /\b(reactivate\s+premium|try\s+premium|redeem\s+.*premium|premium\s*:.*\boff\b|get\s+hired\s+faster)/i;

    headerRoots.forEach((header) => {
      const candidates = new Set();
      header
        .querySelectorAll('a[href*="/premium"], [data-view-name*="premium" i], .premium-upsell-link')
        .forEach((el) => candidates.add(el));

      header.querySelectorAll('a, button').forEach((el) => {
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt && txt.length <= 80 && premiumTextRe.test(txt)) {
          candidates.add(el);
        }
      });

      candidates.forEach((el) => {
        let target = el;
        while (target.parentElement && target.parentElement !== header) {
          const parent = target.parentElement;
          if (parent.matches('nav, ul, header, [role="banner"]')) break;
          const controls = parent.querySelectorAll('a, button');
          if (controls.length > 1) break;
          target = parent;
        }
        target.classList.add('sf-li-chrome-hidden');
      });
    });
  }

  function cleanSidebarPromotedBoxes() {
    const active = isSiteEnabled() && settings.blockAds && !location.pathname.startsWith('/jobs');
    if (!active) {
      document.querySelectorAll('.sf-li-ad-hidden').forEach((el) => {
        el.classList.remove('sf-li-ad-hidden');
      });
      return;
    }

    const isNotificationsPage = (location.pathname || '').startsWith('/notifications');
    const adLabelRe = /^(promoted|sponsored|dipromosikan|bersponsor|promoted by .+|sponsored by .+)$/i;

    const markPromoContainers = (container) => {
      if (!container || container.id === 'sf-li-focus-card') return;

      // 1. Explicit ad banners/iframes inside right rail
      container
        .querySelectorAll(
          '.ad-banner-container, section.ad-banner-container, [data-ad-banner], [data-test-id*="ad-banner"], [data-view-name*="ad-banner" i], iframe[title*="advertisement" i]'
        )
        .forEach((adEl) => {
          const card =
            adEl.closest('section, .artdeco-card, [class*="ad-banner"]') || adEl;
          if (card && card !== container && !card.contains(document.querySelector('main'))) {
            card.classList.add('sf-li-ad-hidden');
          } else {
            adEl.classList.add('sf-li-ad-hidden');
          }
        });

      // 2. Cards inside right rail labeled "Promoted" / "Sponsored" (e.g. /notifications right-column top box)
      const leaves = container.querySelectorAll('span, p, div, a, h2, h3');
      for (const node of leaves) {
        if (node.children.length > 0) continue;
        if (node.closest('#sf-li-focus-card')) continue;
        const txt = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length > 40) continue;
        if (!adLabelRe.test(txt)) continue;

        let card = node.parentElement;
        let bestCard = null;
        while (card && card !== container && card !== document.body) {
          const r = card.getBoundingClientRect();
          if (r.height > 620 || r.width > 520) break;
          if (
            card.matches('section, article, aside > div, .artdeco-card, [role="region"]') ||
            (r.height >= 80 && r.width >= 180)
          ) {
            bestCard = card;
          }
          if (card.parentElement === container) {
            bestCard = card;
            break;
          }
          card = card.parentElement;
        }
        if (bestCard) {
          bestCard.classList.add('sf-li-ad-hidden');
        }
      }
    };

    // Check all right-side asides / complementary rails
    document
      .querySelectorAll('aside, [role="complementary"], .scaffold-layout__aside')
      .forEach((aside) => {
        const r = aside.getBoundingClientRect();
        if (r.left > window.innerWidth * 0.45 || aside.matches('.scaffold-layout__aside')) {
          markPromoContainers(aside);
        }
      });

    // Extra fallback on /notifications in case the right column doesn't use <aside>
    if (isNotificationsPage) {
      const leaves = document.querySelectorAll('span, p, div, a, h2, h3');
      for (const node of leaves) {
        if (node.children.length > 0) continue;
        const txt = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length > 40 || !adLabelRe.test(txt)) continue;
        const nr = node.getBoundingClientRect();
        if (nr.width === 0 || nr.left < window.innerWidth * 0.55) continue;

        let cur = node.parentElement;
        let bestCard = null;
        while (cur && cur !== document.body) {
          const r = cur.getBoundingClientRect();
          if (r.left < window.innerWidth * 0.5 || r.height > 620 || r.width > 500) break;
          if (r.height >= 70 && r.width >= 180) {
            bestCard = cur;
          }
          cur = cur.parentElement;
        }
        if (bestCard) {
          bestCard.classList.add('sf-li-ad-hidden');
        }
      }
    }
  }

  function scanFeed() {
    applyRootFlags();
    cleanHeaderPremiumOffers();
    cleanSidebarPromotedBoxes();
    updateLinkedInSidebar();

    if (isProtectedRoute()) return;

    const entries = findLinkedInPostCards();
    const batch = [];
    let statsChanged = false;

    for (const entry of entries) {
      const res = extractLinkedInCard(entry);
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
    }, 180);
  }

  function rehydrateVisibleCards() {
    document.querySelectorAll('[data-sf-id]').forEach((el) => {
      const id = el.dataset.sfId;
      if (!id) return;
      const isAd = el.dataset.sfAd === '1';
      if (isAd) {
        queueDomUpdate(
          el,
          id,
          isSiteEnabled() && settings.blockAds && !isProtectedRoute() ? 'hidden' : 'allowed',
          'Ad',
          isAd
        );
        return;
      }
      if (!isSiteEnabled() || !settings.enabled || (settingsLoaded && !hasKey) || isSkippedAiRoute()) {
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
  }

  init();
})();
