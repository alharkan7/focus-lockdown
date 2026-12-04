import { DEFAULT_SETTINGS } from '../shared/defaults.js';

const els = {
  form: document.getElementById('settingsForm'),
  statusBanner: document.getElementById('statusBanner'),
  btnSyncLocal: document.getElementById('btnSyncLocal'),
  btnSaveTop: document.getElementById('btnSaveTop'),
  keyTypesafe: document.getElementById('keyTypesafe'),
  keyOpenrouter: document.getElementById('keyOpenrouter'),
  keyGoogle: document.getElementById('keyGoogle'),
  toggleShowKeys: document.getElementById('toggleShowKeys'),
  provider: document.getElementById('provider'),
  fallbackProvider: document.getElementById('fallbackProvider'),
  jevModel: document.getElementById('jevModel'),
  openrouterModel: document.getElementById('openrouterModel'),
  geminiModel: document.getElementById('geminiModel'),
  includeInstructions: document.getElementById('includeInstructions'),
  excludeInstructions: document.getElementById('excludeInstructions'),
  topicsList: document.getElementById('topicsList'),
  btnAddTopic: document.getElementById('btnAddTopic'),
  minRelevance: document.getElementById('minRelevance'),
  borderlineFloor: document.getElementById('borderlineFloor'),
  maxNoise: document.getElementById('maxNoise'),
  minSignalScore: document.getElementById('minSignalScore'),
  siteX: document.getElementById('siteX'),
  siteLinkedIn: document.getElementById('siteLinkedIn'),
  allowMatchingTopic: document.getElementById('allowMatchingTopic'),
  escalateBorderline: document.getElementById('escalateBorderline'),
  showTopicBadge: document.getElementById('showTopicBadge'),
  showFocusCard: document.getElementById('showFocusCard'),
  filterHomeFeedOnly: document.getElementById('filterHomeFeedOnly'),
  blockVideoReels: document.getElementById('blockVideoReels'),
  testPlatform: document.getElementById('testPlatform'),
  testText: document.getElementById('testText'),
  btnRunTest: document.getElementById('btnRunTest'),
  testOutput: document.getElementById('testOutput'),
  cacheInfo: document.getElementById('cacheInfo'),
  btnClearCache: document.getElementById('btnClearCache'),
  btnResetDefaults: document.getElementById('btnResetDefaults'),
  btnExportJson: document.getElementById('btnExportJson'),
  importFile: document.getElementById('importFile'),
};

let loadedSettings = structuredClone(DEFAULT_SETTINGS);

function showStatus(msg, isError = false) {
  els.statusBanner.hidden = false;
  els.statusBanner.textContent = msg;
  els.statusBanner.className = isError ? 'status-banner err' : 'status-banner ok';
}

function createTopicRow(name = '', description = '') {
  const row = document.createElement('div');
  row.className = 'topic-item';

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.placeholder = 'Topic name';
  nameInput.value = name;
  nameInput.dataset.role = 'topic-name';
  nameInput.setAttribute('aria-label', 'Topic name');

  const descInput = document.createElement('input');
  descInput.type = 'text';
  descInput.placeholder = 'Description of posts that match this topic';
  descInput.value = description;
  descInput.dataset.role = 'topic-desc';
  descInput.setAttribute('aria-label', 'Topic description');

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'btn btn-sm btn-danger';
  removeBtn.textContent = 'Remove';
  removeBtn.addEventListener('click', () => row.remove());

  row.append(nameInput, descInput, removeBtn);
  return row;
}

function populateForm(settings) {
  loadedSettings = structuredClone(settings);
  const keys = settings.apiKeys || {};
  const r = settings.rubric || DEFAULT_SETTINGS.rubric;

  els.keyTypesafe.value = keys.typesafe || '';
  els.keyOpenrouter.value = keys.openrouter || '';
  els.keyGoogle.value = keys.google || '';

  els.provider.value = r.provider || 'jev';
  els.fallbackProvider.value = r.fallbackProvider || 'openrouter';
  els.jevModel.value = r.jevModel || 'jev-latest';
  els.openrouterModel.value = r.openrouterModel || 'google/gemini-3.8-flash';
  els.geminiModel.value = r.geminiModel || 'gemini-3.8-flash';

  els.includeInstructions.value = r.includeInstructions || '';
  els.excludeInstructions.value = r.excludeInstructions || '';

  els.topicsList.textContent = '';
  for (const [name, desc] of Object.entries(r.topics || {})) {
    els.topicsList.appendChild(createTopicRow(name, desc));
  }

  els.minRelevance.value = String(r.minRelevance ?? 0.2);
  els.borderlineFloor.value = String(r.borderlineFloor ?? 0.1);
  els.maxNoise.value = String(r.maxNoise ?? 0.55);
  els.minSignalScore.value = String(r.minSignalScore ?? 0.4);
  els.allowMatchingTopic.checked = Boolean(r.allowMatchingTopic);
  els.escalateBorderline.checked = Boolean(r.escalateBorderline);
  els.showTopicBadge.checked = Boolean(r.showTopicBadge);

  els.showFocusCard.checked = Boolean(settings.showFocusCard);
  els.filterHomeFeedOnly.checked = settings.filterHomeFeedOnly !== false;
  els.blockVideoReels.checked = settings.blockVideoReels !== false;
  els.siteX.checked = settings.sites?.x !== false;
  els.siteLinkedIn.checked = settings.sites?.linkedin !== false;
}

function collectFormSettings() {
  const topics = {};
  els.topicsList.querySelectorAll('.topic-item').forEach((row) => {
    const name = row.querySelector('[data-role="topic-name"]')?.value.trim();
    const desc = row.querySelector('[data-role="topic-desc"]')?.value.trim();
    if (name) {
      topics[name] = desc || name;
    }
  });
  if (!Object.keys(topics).some((k) => k.toLowerCase() === 'other')) {
    topics.Other = DEFAULT_SETTINGS.rubric.topics.Other;
  }

  return {
    ...loadedSettings,
    showFocusCard: els.showFocusCard.checked,
    filterHomeFeedOnly: els.filterHomeFeedOnly.checked,
    blockVideoReels: els.blockVideoReels.checked,
    sites: {
      x: els.siteX.checked,
      linkedin: els.siteLinkedIn.checked,
    },
    apiKeys: {
      typesafe: els.keyTypesafe.value.trim(),
      openrouter: els.keyOpenrouter.value.trim(),
      google: els.keyGoogle.value.trim(),
    },
    rubric: {
      ...loadedSettings.rubric,
      provider: els.provider.value,
      fallbackProvider: els.fallbackProvider.value,
      jevModel: els.jevModel.value.trim() || 'jev-latest',
      openrouterModel: els.openrouterModel.value.trim() || 'google/gemini-3.8-flash',
      geminiModel: els.geminiModel.value.trim() || 'gemini-3.8-flash',
      includeInstructions: els.includeInstructions.value.trim(),
      excludeInstructions: els.excludeInstructions.value.trim(),
      topics,
      minRelevance: Number(els.minRelevance.value),
      borderlineFloor: Number(els.borderlineFloor.value),
      maxNoise: Number(els.maxNoise.value),
      minSignalScore: Number(els.minSignalScore.value),
      allowMatchingTopic: els.allowMatchingTopic.checked,
      escalateBorderline: els.escalateBorderline.checked,
      showTopicBadge: els.showTopicBadge.checked,
    },
  };
}

async function saveCurrentForm() {
  try {
    const next = collectFormSettings();
    const resp = await chrome.runtime.sendMessage({
      type: 'SAVE_SETTINGS',
      settings: next,
    });
    if (resp?.ok) {
      populateForm(resp.settings);
      const extra = resp.cacheCleared ? ' Cache cleared so open X and LinkedIn tabs re-screen with the new rubric.' : '';
      showStatus(`Settings saved.${extra}`);
      await refreshCacheCount();
    } else {
      showStatus(resp?.error || 'Could not save settings.', true);
    }
  } catch (err) {
    showStatus(`Save failed: ${err?.message || err}`, true);
  }
}

async function refreshCacheCount() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_ACTIVE_STATS' });
    if (resp?.ok) {
      const n = resp.cacheSize ?? 0;
      els.cacheInfo.textContent = `${n} cached verdict${n === 1 ? '' : 's'}`;
    }
  } catch {
    // Ignore
  }
}

async function init() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_ACTIVE_STATS' });
    if (resp?.ok && resp.settings) {
      populateForm(resp.settings);
      const n = resp.cacheSize ?? 0;
      els.cacheInfo.textContent = `${n} cached verdict${n === 1 ? '' : 's'}`;
    }
  } catch (err) {
    showStatus(`Failed to load settings: ${err?.message || err}`, true);
  }
}

els.toggleShowKeys.addEventListener('change', () => {
  const type = els.toggleShowKeys.checked ? 'text' : 'password';
  els.keyTypesafe.type = type;
  els.keyOpenrouter.type = type;
  els.keyGoogle.type = type;
});

els.btnAddTopic.addEventListener('click', () => {
  const row = createTopicRow('', '');
  els.topicsList.appendChild(row);
  row.querySelector('input')?.focus();
});

els.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  await saveCurrentForm();
});

els.btnSaveTop.addEventListener('click', saveCurrentForm);

els.btnSyncLocal.addEventListener('click', async () => {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'SYNC_LOCAL_DEFAULTS' });
    if (resp?.ok) {
      populateForm(resp.settings);
      await refreshCacheCount();
      showStatus('Synced API keys & rubric from local_defaults.json.');
    } else {
      showStatus(resp?.error || 'Sync failed.', true);
    }
  } catch (err) {
    showStatus(`Sync error: ${err?.message || err}`, true);
  }
});

els.btnRunTest.addEventListener('click', async () => {
  els.btnRunTest.disabled = true;
  els.testOutput.hidden = false;
  els.testOutput.textContent = 'Running live classifier test…';
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'TEST_CLASSIFIER',
      platform: els.testPlatform.value,
      text: els.testText.value,
      settingsOverride: collectFormSettings(),
    });
    if (resp?.ok) {
      const v = resp.verdict;
      els.testOutput.textContent = JSON.stringify(
        {
          decision: v.allow ? 'KEEP' : 'HIDE',
          provider: v.providerUsed,
          latencyMs: resp.elapsedMs,
          topic: v.topic,
          relevanceProb: v.relevanceProb,
          noiseProb: v.noiseProb,
          signalScore: v.signalScore,
          ...(v.error ? { error: v.error } : {}),
        },
        null,
        2
      );
    } else {
      els.testOutput.textContent = `Error: ${resp?.error || 'Unknown error'}`;
    }
  } catch (err) {
    els.testOutput.textContent = `Error: ${err?.message || err}`;
  } finally {
    els.btnRunTest.disabled = false;
  }
});

els.btnClearCache.addEventListener('click', async () => {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'CLEAR_CACHE' });
    if (resp?.ok) {
      await refreshCacheCount();
      showStatus('Verdict cache cleared.');
    }
  } catch (err) {
    showStatus(`Clear cache failed: ${err?.message || err}`, true);
  }
});

els.btnResetDefaults.addEventListener('click', async () => {
  const preserveKeys = collectFormSettings().apiKeys;
  const reset = {
    ...structuredClone(DEFAULT_SETTINGS),
    apiKeys: preserveKeys,
  };
  populateForm(reset);
  await saveCurrentForm();
});

els.btnExportJson.addEventListener('click', () => {
  const snapshot = collectFormSettings();
  const safeExport = {
    ...snapshot,
    apiKeys: { typesafe: '', openrouter: '', google: '' },
  };
  const blob = new Blob([JSON.stringify(safeExport, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'signal-filter-rubric.json';
  a.click();
  URL.revokeObjectURL(url);
  showStatus('Exported rubric JSON (API keys excluded for safety).');
});

els.importFile.addEventListener('change', async () => {
  const file = els.importFile.files?.[0];
  els.importFile.value = '';
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    const currentKeys = collectFormSettings().apiKeys;
    const merged = {
      ...parsed,
      apiKeys: {
        typesafe: parsed?.apiKeys?.typesafe || currentKeys.typesafe,
        openrouter: parsed?.apiKeys?.openrouter || currentKeys.openrouter,
        google: parsed?.apiKeys?.google || currentKeys.google,
      },
    };
    populateForm(merged);
    await saveCurrentForm();
  } catch (err) {
    showStatus(`Invalid JSON file: ${err?.message || err}`, true);
  }
});

document.addEventListener('DOMContentLoaded', init);
