export const STORAGE_KEYS = {
  SETTINGS: 'sf_settings',
  CACHE: 'sf_verdict_cache',
  RUBRIC_HASH: 'sf_rubric_hash',
  TAB_STATS: 'sf_tab_stats',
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
    AI: 'Artificial intelligence, LLMs, machine learning, NLP, AI agents, neural networks, RAG, multimodal AI, AI tools or demos',
    Science: 'Physics, biology, chemistry, mathematics, neuroscience, scientific discoveries, science communication',
    Research: 'Academic papers, preprints, benchmarks, experiments, computational communication, computational social science, digital media, fact-checking, misinformation, AI in research or education, calls for papers, PhD or lab research',
    Tech: 'Software engineering, full-stack development, coding, systems, data engineering, developer tools, hardware, tech news',
    Startups: 'Startups, business strategy, entrepreneurship, venture funding, accelerators, residencies, product launches, indie building',
    Opportunities: 'Job vacancies, hiring announcements, and openings in AI engineering, machine learning, software engineering, data science, research scientist or engineer, visiting researcher, research assistant, lecturer, or founding engineer roles; scholarships, fellowships, research grants, calls for papers, internships, competitions, and career or academic opportunities',
    Other: 'Everything else outside AI, science, research, tech, startups, business, and career/academic opportunities',
  },
  signalCriteria: [
    'Low signal: superficial filler, clickbait, meme, spam, generic motivational platitude, engagement bait, complaining, venting, ranting, or petty/judgmental/cynical/snarky commentary (julid, nyinyir, sambat, sindir)',
    'Medium signal: interesting update, useful link, substantive commentary, job vacancy or opportunity announcement, call for papers, or practical demo',
    'High signal: deep technical insight, original research, rigorous benchmark or engineering breakdown, substantive business analysis, or high-value career/academic/research opportunity',
  ],
  includeInstructions:
    'AI, LLMs, AI agents, machine learning, NLP, data science, software engineering, full-stack engineering, tech news, science, academic research, computational communication, digital media, fact-checking, science communication, AI in research or education, startups, venture funding, accelerators, research grants, scholarships, fellowships, calls for papers, and job vacancies or hiring announcements for AI, ML, research, data science, software engineering, or academic roles',
  excludeInstructions:
    'Drama, politics, ragebait, celebrity gossip, mindless memes, clickbait, shallow engagement farming or bait questions (e.g. "agree?", "setuju gak?", "menurut kalian?", "comment X to get PDF"), generic motivational quotes, humblebrags, performative corporate platitudes, unrelated sales pitches, complaining, venting, ranting, workplace/HR/salary gripes, or petty, judgmental, shady, spiteful, snarky, passive-aggressive, or cynical posts mocking or policing others (including Bahasa Indonesia julid, nyinyir, sambat, ngeluh, sindir, or curhat posts)',
};

export const DEFAULT_SETTINGS = {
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
    sites: {
      ...DEFAULT_SETTINGS.sites,
      ...(b.sites || {}),
      ...(o.sites || {}),
    },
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
