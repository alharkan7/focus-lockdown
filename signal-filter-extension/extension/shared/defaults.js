export const STORAGE_KEYS = {
  SETTINGS: 'xf_settings',
  CACHE: 'xf_verdict_cache',
  RUBRIC_HASH: 'xf_rubric_hash',
  TAB_STATS: 'xf_tab_stats',
};

export const DEFAULT_RUBRIC = {
  provider: 'jev',
  fallbackProvider: 'openrouter',
  jevModel: 'jev-latest',
  openrouterModel: 'google/gemini-3.8-flash',
  geminiModel: 'gemini-3.8-flash',
  showTopicBadge: false,
  minRelevance: 0.20,
  borderlineFloor: 0.10,
  maxNoise: 0.55,
  minSignalScore: 0.40,
  allowMatchingTopic: true,
  escalateBorderline: false,
  topics: {
    AI: 'Artificial intelligence, LLMs, machine learning, agents, neural networks, AI tools or demos',
    Science: 'Physics, biology, chemistry, mathematics, neuroscience, scientific discoveries',
    Research: 'Academic papers, preprints, benchmarks, experiments, technical explainers, PhD or lab research',
    Tech: 'Software engineering, coding, systems, developer tools, hardware, tech news',
    Startups: 'Startups, business strategy, entrepreneurship, venture funding, grants, product launches, indie building',
    Opportunities: 'Scholarships, fellowships, research grants, internships, job vacancies, hiring announcements, competitions, and career or academic opportunities',
    Other: 'Everything else outside AI, science, research, tech, startups, business, and career/academic opportunities',
  },
  signalCriteria: [
    'Low signal, superficial filler, clickbait, meme, or spam',
    'Medium signal, interesting update, useful link, commentary, opportunity announcement, or practical demo',
    'High signal, deep technical insight, original research, substantive business analysis, or high-value opportunity',
  ],
  includeInstructions:
    'AI, machine learning, science, research, software engineering, tech news, startups, business, funding, grants, scholarships, fellowships, job vacancies, hiring, or career and academic opportunities',
  excludeInstructions:
    'Drama, politics, ragebait, celebrity gossip, mindless memes, clickbait, or shallow engagement farming',
};

export const DEFAULT_SETTINGS = {
  enabled: true,
  blockAds: true,
  hideDistractions: true,
  blockVideoReels: true,
  showFocusCard: true,
  peekHidden: false,
  filterHomeFeedOnly: true,
  apiKeys: {
    typesafe: '',
    openrouter: '',
    google: '',
  },
  rubric: DEFAULT_RUBRIC,
};

export function mergeSettings(base, override) {
  const b = base || DEFAULT_SETTINGS;
  const o = override || {};
  const baseRubric = b.rubric || DEFAULT_RUBRIC;
  const overRubric = o.rubric || {};

  const mergedTopics =
    overRubric.topics && Object.keys(overRubric.topics).length > 0
      ? { ...overRubric.topics }
      : { ...baseRubric.topics };

  const mergedSignalCriteria =
    Array.isArray(overRubric.signalCriteria) && overRubric.signalCriteria.length > 0
      ? [...overRubric.signalCriteria]
      : [...baseRubric.signalCriteria];

  return {
    ...DEFAULT_SETTINGS,
    ...b,
    ...o,
    apiKeys: {
      ...DEFAULT_SETTINGS.apiKeys,
      ...(b.apiKeys || {}),
      ...(o.apiKeys || {}),
    },
    rubric: {
      ...DEFAULT_RUBRIC,
      ...baseRubric,
      ...overRubric,
      topics: mergedTopics,
      signalCriteria: mergedSignalCriteria,
    },
  };
}

export function hasAnyApiKey(settings) {
  const keys = settings?.apiKeys || {};
  return Boolean(
    (keys.typesafe || '').trim() ||
    (keys.openrouter || '').trim() ||
    (keys.google || '').trim()
  );
}

export function getDisplayTopics(rubric) {
  const keys = Object.keys(rubric?.topics || {});
  const filtered = keys.filter((k) => k.toLowerCase() !== 'other');
  return filtered.length > 0 ? filtered : ['AI', 'Research', 'Science', 'Tech'];
}

export async function computeRubricHash(rubric) {
  const normalized = {
    provider: rubric.provider,
    fallbackProvider: rubric.fallbackProvider,
    jevModel: rubric.jevModel,
    openrouterModel: rubric.openrouterModel,
    geminiModel: rubric.geminiModel,
    minRelevance: Number(rubric.minRelevance),
    borderlineFloor: Number(rubric.borderlineFloor),
    maxNoise: Number(rubric.maxNoise),
    minSignalScore: Number(rubric.minSignalScore),
    allowMatchingTopic: Boolean(rubric.allowMatchingTopic),
    escalateBorderline: Boolean(rubric.escalateBorderline),
    topics: Object.fromEntries(
      Object.entries(rubric.topics || {}).sort(([a], [b]) => a.localeCompare(b))
    ),
    signalCriteria: rubric.signalCriteria || [],
    includeInstructions: rubric.includeInstructions || '',
    excludeInstructions: rubric.excludeInstructions || '',
  };

  const data = new TextEncoder().encode(JSON.stringify(normalized));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16);
}

export async function loadLocalDefaults() {
  if (typeof chrome === 'undefined' || !chrome.runtime?.getURL) {
    return null;
  }
  try {
    const url = chrome.runtime.getURL('local_defaults.json');
    const resp = await fetch(url);
    if (!resp.ok) return null;
    const json = await resp.json();
    if (!json || typeof json !== 'object') return null;
    return json;
  } catch {
    return null;
  }
}
