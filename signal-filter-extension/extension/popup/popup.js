const els = {
  siteBadge: document.getElementById('siteBadge'),
  statusPill: document.getElementById('statusPill'),
  keyBanner: document.getElementById('keyBanner'),
  statKept: document.getElementById('statKept'),
  statHidden: document.getElementById('statHidden'),
  statAds: document.getElementById('statAds'),
  statCache: document.getElementById('statCache'),
  pendingLine: document.getElementById('pendingLine'),
  toggleEnabled: document.getElementById('toggleEnabled'),
  toggleAds: document.getElementById('toggleAds'),
  toggleDistractions: document.getElementById('toggleDistractions'),
  togglePeek: document.getElementById('togglePeek'),
  btnOptions: document.getElementById('btnOptions'),
  btnClearCache: document.getElementById('btnClearCache'),
  toast: document.getElementById('toast'),
};

let currentSettings = null;
let currentHasKey = false;
let currentPlatform = null;

function showToast(msg) {
  els.toast.textContent = msg;
}

function renderStatus(settings, hasKey) {
  els.keyBanner.hidden = hasKey;
  const siteDisabled = currentPlatform && settings.sites?.[currentPlatform] === false;

  if (currentPlatform) {
    els.siteBadge.hidden = false;
    els.siteBadge.textContent = currentPlatform === 'linkedin' ? 'LinkedIn' : 'X';
  } else {
    els.siteBadge.hidden = true;
  }

  if (!settings.enabled || siteDisabled) {
    els.statusPill.textContent = siteDisabled ? 'Site Off' : 'Paused';
    els.statusPill.className = 'pill pill-muted';
  } else if (!hasKey) {
    els.statusPill.textContent = 'No API Key';
    els.statusPill.className = 'pill pill-warn';
  } else if (settings.peekHidden) {
    els.statusPill.textContent = 'Peeking';
    els.statusPill.className = 'pill pill-warn';
  } else {
    els.statusPill.textContent = 'Active';
    els.statusPill.className = 'pill pill-active';
  }

  els.toggleEnabled.checked = Boolean(settings.enabled);
  els.toggleAds.checked = Boolean(settings.blockAds);
  els.toggleDistractions.checked = Boolean(settings.hideDistractions);
  els.togglePeek.checked = Boolean(settings.peekHidden);
}

function renderStats(stats, cacheSize) {
  els.statKept.textContent = String(stats?.kept ?? 0);
  els.statHidden.textContent = String(stats?.hidden ?? 0);
  els.statAds.textContent = String(stats?.ads ?? 0);
  els.statCache.textContent = String(cacheSize ?? 0);

  const pending = Number(stats?.pending ?? 0);
  if (pending > 0) {
    els.pendingLine.hidden = false;
    els.pendingLine.textContent = `Classifying ${pending} post${pending === 1 ? '' : 's'}…`;
  } else {
    els.pendingLine.hidden = true;
  }
}

async function savePartial(patch, label) {
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'SAVE_SETTINGS',
      settings: patch,
    });
    if (resp?.ok) {
      currentSettings = resp.settings;
      currentHasKey = resp.hasKey;
      renderStatus(currentSettings, currentHasKey);
      showToast(label);
    } else {
      showToast(resp?.error || 'Could not save setting');
    }
  } catch (err) {
    showToast(`Error: ${err?.message || err}`);
  }
}

async function loadState() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const tabId = tab?.id;

    let liveStats = null;
    if (tabId) {
      try {
        const pageResp = await chrome.tabs.sendMessage(tabId, { type: 'GET_PAGE_STATS' });
        if (pageResp?.ok && pageResp.stats) {
          liveStats = pageResp.stats;
        }
      } catch {
        // Active tab is not an X or LinkedIn tab
      }
    }

    const resp = await chrome.runtime.sendMessage({
      type: 'GET_ACTIVE_STATS',
      tabId,
    });
    if (resp?.ok) {
      const effectiveStats = liveStats || resp.stats;
      currentPlatform = effectiveStats?.platform || null;
      currentSettings = resp.settings;
      currentHasKey = resp.hasKey;
      renderStatus(currentSettings, currentHasKey);
      renderStats(effectiveStats, resp.cacheSize);
    }
  } catch (err) {
    showToast(`Failed to load status: ${err?.message || err}`);
  }
}

els.toggleEnabled.addEventListener('change', async () => {
  const on = els.toggleEnabled.checked;
  await savePartial({ enabled: on }, on ? 'AI filtering enabled' : 'AI filtering paused');
});

els.toggleAds.addEventListener('change', async () => {
  const on = els.toggleAds.checked;
  await savePartial({ blockAds: on }, on ? 'Ad blocking enabled' : 'Ad blocking off');
});

els.toggleDistractions.addEventListener('change', async () => {
  const on = els.toggleDistractions.checked;
  await savePartial({ hideDistractions: on }, on ? 'Distractions hidden' : 'Distractions shown');
});

els.togglePeek.addEventListener('change', async () => {
  const on = els.togglePeek.checked;
  await savePartial({ peekHidden: on }, on ? 'Peeking hidden posts' : 'Hidden posts collapsed');
});

els.btnOptions.addEventListener('click', async () => {
  await chrome.runtime.openOptionsPage();
});

els.btnClearCache.addEventListener('click', async () => {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'CLEAR_CACHE' });
    if (resp?.ok) {
      els.statCache.textContent = '0';
      showToast('Verdict cache cleared — feed will re-screen');
    }
  } catch (err) {
    showToast(`Error clearing cache: ${err?.message || err}`);
  }
});

document.addEventListener('DOMContentLoaded', loadState);
