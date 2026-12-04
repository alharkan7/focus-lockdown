import {
  DEFAULT_SETTINGS,
  STORAGE_KEYS,
  computeRubricHash,
  hasAnyApiKey,
  loadLocalDefaults,
  mergeSettings,
} from '../shared/defaults.js';
import { classifyItem } from '../shared/classifier.js';

const PRUNE_ALARM = 'sf-prune-cache';
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 5000;
const MAX_CONCURRENCY = 6;
const SUPPORTED_TAB_URLS = [
  'https://x.com/*',
  'https://twitter.com/*',
  'https://www.linkedin.com/*',
  'https://linkedin.com/*',
];

// Serializes chrome.storage.local cache writes within an active SW turn so concurrent verdicts don't clobber each other.
const pendingCacheWrites = [];
let isFlushingCache = false;

async function flushCacheWrites() {
  if (isFlushingCache) return;
  isFlushingCache = true;
  try {
    while (pendingCacheWrites.length > 0) {
      const batch = pendingCacheWrites.splice(0, pendingCacheWrites.length);
      const { [STORAGE_KEYS.CACHE]: cache = {} } = await chrome.storage.local.get(STORAGE_KEYS.CACHE);
      const now = Date.now();
      for (const { id, verdict } of batch) {
        if (!verdict.persistable) continue;
        cache[id] = {
          allow: Boolean(verdict.allow),
          topic: verdict.topic || '',
          relevanceProb: verdict.relevanceProb ?? 0,
          noiseProb: verdict.noiseProb ?? 0,
          signalScore: verdict.signalScore ?? 0,
          ts: now,
        };
      }

      const keys = Object.keys(cache);
      if (keys.length > MAX_CACHE_ENTRIES) {
        const sorted = Object.entries(cache).sort(
          (a, b) => Number(b[1]?.ts || 0) - Number(a[1]?.ts || 0)
        );
        await chrome.storage.local.set({
          [STORAGE_KEYS.CACHE]: Object.fromEntries(sorted.slice(0, MAX_CACHE_ENTRIES)),
        });
      } else {
        await chrome.storage.local.set({ [STORAGE_KEYS.CACHE]: cache });
      }
    }
  } catch (err) {
    console.warn('[Signal Filter] cache write error:', err);
  } finally {
    isFlushingCache = false;
  }
}

async function enqueueCachePut(verdictEntries) {
  if (!verdictEntries.length) return;
  pendingCacheWrites.push(...verdictEntries);
  await flushCacheWrites();
}

async function ensureInitialized() {
  const stored = await chrome.storage.local.get([
    STORAGE_KEYS.SETTINGS,
    STORAGE_KEYS.RUBRIC_HASH,
  ]);

  let settings = stored[STORAGE_KEYS.SETTINGS];
  if (!settings) {
    const localDefaults = await loadLocalDefaults();
    settings = mergeSettings(DEFAULT_SETTINGS, localDefaults || {});
    const hash = await computeRubricHash(settings.rubric);
    await chrome.storage.local.set({
      [STORAGE_KEYS.SETTINGS]: settings,
      [STORAGE_KEYS.RUBRIC_HASH]: hash,
    });
    return settings;
  }

  const normalized = mergeSettings(DEFAULT_SETTINGS, settings);
  if (!hasAnyApiKey(normalized)) {
    const localDefaults = await loadLocalDefaults();
    if (localDefaults && hasAnyApiKey(localDefaults)) {
      const hydrated = mergeSettings(normalized, { apiKeys: localDefaults.apiKeys });
      await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: hydrated });
      return hydrated;
    }
  }
  return normalized;
}

async function pruneCache() {
  const { [STORAGE_KEYS.CACHE]: cache = {} } = await chrome.storage.local.get(STORAGE_KEYS.CACHE);
  const cutoff = Date.now() - CACHE_TTL_MS;
  const entries = Object.entries(cache).filter(([, v]) => v && Number(v.ts || 0) >= cutoff);

  entries.sort((a, b) => Number(b[1].ts || 0) - Number(a[1].ts || 0));
  const trimmed = Object.fromEntries(entries.slice(0, MAX_CACHE_ENTRIES));
  await chrome.storage.local.set({ [STORAGE_KEYS.CACHE]: trimmed });
  return Object.keys(trimmed).length;
}

async function broadcastToSupportedTabs(message) {
  try {
    const tabs = await chrome.tabs.query({
      url: SUPPORTED_TAB_URLS,
    });
    await Promise.all(
      tabs.map(async (tab) => {
        if (!tab.id) return;
        try {
          await chrome.tabs.sendMessage(tab.id, message);
        } catch {
          // Tab may not have content script loaded yet
        }
      })
    );
  } catch (err) {
    console.warn('[Signal Filter] broadcast failed:', err);
  }
}

async function updateBadgeForTab(tabId, stats, settings) {
  if (!tabId) return;
  try {
    const platform = stats?.platform === 'linkedin' ? 'linkedin' : 'x';
    const siteEnabled = settings.sites?.[platform] !== false;
    if (!settings.enabled || !siteEnabled) {
      await chrome.action.setBadgeText({ tabId, text: 'OFF' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#536471' });
      return;
    }
    if (!hasAnyApiKey(settings)) {
      await chrome.action.setBadgeText({ tabId, text: '!' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#d97706' });
      return;
    }
    const hiddenTotal = Number(stats?.hidden || 0) + Number(stats?.ads || 0);
    const label = hiddenTotal > 999 ? '999+' : hiddenTotal > 0 ? String(hiddenTotal) : '';
    const color = platform === 'linkedin' ? '#0a66c2' : '#1d9bf0';
    await chrome.action.setBadgeText({ tabId, text: label });
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
  } catch {
    // Tab may have closed
  }
}

async function runWithConcurrency(items, workerFn) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (!next) break;
      await workerFn(next);
    }
  });
  await Promise.all(workers);
}

async function handleClassifyBatch(items, tabId) {
  const settings = await ensureInitialized();
  const hasKey = hasAnyApiKey(settings);
  const platform = items[0]?.platform === 'linkedin' ? 'linkedin' : 'x';
  const siteEnabled = settings.sites?.[platform] !== false;

  if (!settings.enabled || !siteEnabled || !hasKey) {
    return {
      verdicts: [],
      disabled: !settings.enabled || !siteEnabled,
      missingKey: !hasKey,
    };
  }

  const { [STORAGE_KEYS.CACHE]: cache = {} } = await chrome.storage.local.get(STORAGE_KEYS.CACHE);
  const immediateVerdicts = [];
  const misses = [];

  for (const item of items) {
    if (!item || !item.id || !item.text) continue;
    const hit = cache[item.id];
    if (hit) {
      immediateVerdicts.push({
        id: item.id,
        allow: Boolean(hit.allow),
        topic: hit.topic || '',
        cached: true,
      });
    } else {
      misses.push(item);
    }
  }

  if (misses.length > 0) {
    const resolvedForCache = [];
    // Run asynchronously after returning immediate cache hits so cached items reveal in <2ms
    (async () => {
      try {
        await runWithConcurrency(misses, async (item) => {
          const verdict = await classifyItem(item, settings);
          if (verdict.persistable) {
            resolvedForCache.push({ id: item.id, verdict });
          }
          if (tabId) {
            try {
              await chrome.tabs.sendMessage(tabId, {
                type: 'VERDICTS',
                verdicts: [
                  {
                    id: item.id,
                    allow: Boolean(verdict.allow),
                    topic: verdict.topic || '',
                    cached: false,
                  },
                ],
              });
            } catch {
              // Tab closed or navigated
            }
          }
        });
        await enqueueCachePut(resolvedForCache);
      } catch (err) {
        console.warn('[Signal Filter] batch classification error:', err);
      }
    })();
  }

  return {
    verdicts: immediateVerdicts,
    disabled: false,
    missingKey: false,
    queued: misses.length,
  };
}

// --- Top-level synchronous MV3 event registrations ---

chrome.runtime.onInstalled.addListener(async () => {
  await ensureInitialized();
  await pruneCache();
  await chrome.alarms.create(PRUNE_ALARM, { periodInMinutes: 720 });
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === PRUNE_ALARM) {
    await pruneCache();
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    const { [STORAGE_KEYS.TAB_STATS]: allStats = {} } = await chrome.storage.session.get(
      STORAGE_KEYS.TAB_STATS
    );
    if (tabId in allStats) {
      delete allStats[tabId];
      await chrome.storage.session.set({ [STORAGE_KEYS.TAB_STATS]: allStats });
    }
  } catch {
    // Ignore session cleanup failures
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case 'GET_SETTINGS': {
          const settings = await ensureInitialized();
          sendResponse({
            ok: true,
            settings,
            hasKey: hasAnyApiKey(settings),
          });
          return;
        }

        case 'SAVE_SETTINGS': {
          const current = await ensureInitialized();
          const merged = mergeSettings(current, message.settings || {});
          const prevHash = (
            await chrome.storage.local.get(STORAGE_KEYS.RUBRIC_HASH)
          )[STORAGE_KEYS.RUBRIC_HASH];
          const nextHash = await computeRubricHash(merged.rubric);
          const rubricChanged = Boolean(prevHash && prevHash !== nextHash);

          const writes = {
            [STORAGE_KEYS.SETTINGS]: merged,
            [STORAGE_KEYS.RUBRIC_HASH]: nextHash,
          };
          if (rubricChanged) {
            writes[STORAGE_KEYS.CACHE] = {};
          }
          await chrome.storage.local.set(writes);

          await broadcastToSupportedTabs({
            type: 'SETTINGS_UPDATED',
            settings: merged,
            hasKey: hasAnyApiKey(merged),
            cacheCleared: rubricChanged,
          });

          sendResponse({
            ok: true,
            settings: merged,
            hasKey: hasAnyApiKey(merged),
            cacheCleared: rubricChanged,
          });
          return;
        }

        case 'SYNC_LOCAL_DEFAULTS': {
          const localDefaults = await loadLocalDefaults();
          if (!localDefaults) {
            sendResponse({
              ok: false,
              error: 'local_defaults.json not found. Run python3 signal-filter-extension/sync_defaults.py first.',
            });
            return;
          }
          const current = await ensureInitialized();
          const merged = mergeSettings(current, localDefaults);
          const nextHash = await computeRubricHash(merged.rubric);
          await chrome.storage.local.set({
            [STORAGE_KEYS.SETTINGS]: merged,
            [STORAGE_KEYS.RUBRIC_HASH]: nextHash,
            [STORAGE_KEYS.CACHE]: {},
          });
          await broadcastToSupportedTabs({
            type: 'SETTINGS_UPDATED',
            settings: merged,
            hasKey: hasAnyApiKey(merged),
            cacheCleared: true,
          });
          sendResponse({
            ok: true,
            settings: merged,
            hasKey: hasAnyApiKey(merged),
            cacheCleared: true,
          });
          return;
        }

        case 'CLASSIFY_BATCH': {
          const items = Array.isArray(message.items) ? message.items : [];
          const result = await handleClassifyBatch(items, sender?.tab?.id);
          sendResponse({ ok: true, ...result });
          return;
        }

        case 'UPDATE_TAB_STATS': {
          const tabId = sender?.tab?.id;
          const settings = await ensureInitialized();
          if (tabId) {
            const { [STORAGE_KEYS.TAB_STATS]: allStats = {} } = await chrome.storage.session.get(
              STORAGE_KEYS.TAB_STATS
            );
            allStats[tabId] = {
              platform: message.stats?.platform === 'linkedin' ? 'linkedin' : 'x',
              kept: Number(message.stats?.kept || 0),
              hidden: Number(message.stats?.hidden || 0),
              ads: Number(message.stats?.ads || 0),
              pending: Number(message.stats?.pending || 0),
              topicCounts: message.stats?.topicCounts || {},
              updatedAt: Date.now(),
            };
            await chrome.storage.session.set({ [STORAGE_KEYS.TAB_STATS]: allStats });
            await updateBadgeForTab(tabId, allStats[tabId], settings);
          }
          sendResponse({ ok: true });
          return;
        }

        case 'GET_ACTIVE_STATS': {
          const settings = await ensureInitialized();
          const tabId = message.tabId;
          const { [STORAGE_KEYS.TAB_STATS]: allStats = {} } = await chrome.storage.session.get(
            STORAGE_KEYS.TAB_STATS
          );
          const { [STORAGE_KEYS.CACHE]: cache = {} } = await chrome.storage.local.get(
            STORAGE_KEYS.CACHE
          );
          sendResponse({
            ok: true,
            settings,
            hasKey: hasAnyApiKey(settings),
            stats: (tabId && allStats[tabId]) || null,
            cacheSize: Object.keys(cache).length,
          });
          return;
        }

        case 'CLEAR_CACHE': {
          await chrome.storage.local.set({ [STORAGE_KEYS.CACHE]: {} });
          await broadcastToSupportedTabs({ type: 'CACHE_CLEARED' });
          sendResponse({ ok: true });
          return;
        }

        case 'TEST_CLASSIFIER': {
          const settings = message.settingsOverride
            ? mergeSettings(await ensureInitialized(), message.settingsOverride)
            : await ensureInitialized();
          if (!hasAnyApiKey(settings)) {
            sendResponse({ ok: false, error: 'Add at least one API key first.' });
            return;
          }
          const platform = message.platform === 'linkedin' ? 'linkedin' : 'x';
          const defaultSample =
            platform === 'linkedin'
              ? 'We are hiring a Senior AI Engineer & Research Scientist (LLMs, agents, full-stack Python/TypeScript) to work on applied AI systems. Remote-friendly.'
              : '@karpathy: New deep-dive on LLM tokenization edge cases and byte-level BPE trade-offs.';
          const sampleText = String(message.text || '').trim() || defaultSample;
          const started = performance.now();
          const verdict = await classifyItem(
            { id: `${platform}:test`, platform, text: sampleText },
            settings
          );
          const elapsedMs = Math.round(performance.now() - started);
          sendResponse({ ok: true, verdict, elapsedMs });
          return;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${message?.type}` });
      }
    } catch (err) {
      console.error('[Signal Filter] message handler error:', err);
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();
  return true;
});
