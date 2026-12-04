const REQUEST_TIMEOUT_MS = 15000;

export function decideVerdict(relevance, noise, signalScore, topic, rubric, providerUsed = '') {
  const safeRel = Number.isFinite(Number(relevance)) ? Number(relevance) : 0.0;
  const safeNoise = Number.isFinite(Number(noise)) ? Number(noise) : 1.0;
  const safeSig = Number.isFinite(Number(signalScore)) ? Number(signalScore) : 0.0;
  const safeTopic = typeof topic === 'string' && topic.trim() ? topic.trim() : 'Other';

  const topicMatched =
    Boolean(rubric.allowMatchingTopic) && safeTopic.toLowerCase() !== 'other';

  let allow = false;
  if (safeNoise > Number(rubric.maxNoise)) {
    allow = false;
  } else if (
    topicMatched &&
    (safeRel >= Number(rubric.borderlineFloor) || safeSig >= 0.15)
  ) {
    allow = true;
  } else if (safeRel >= Number(rubric.minRelevance)) {
    allow = true;
  } else if (safeSig >= Number(rubric.minSignalScore)) {
    allow = true;
  }

  return {
    allow,
    topic: safeTopic,
    relevanceProb: safeRel,
    noiseProb: safeNoise,
    signalScore: safeSig,
    persistable: true,
    providerUsed,
  };
}

export function parseLlmJsonVerdict(rawText, rubric, providerUsed) {
  let cleaned = String(rawText || '').trim();
  if (cleaned.startsWith('```json')) cleaned = cleaned.slice(7);
  if (cleaned.startsWith('```')) cleaned = cleaned.slice(3);
  if (cleaned.endsWith('```')) cleaned = cleaned.slice(0, -3);
  cleaned = cleaned.trim();

  const obj = JSON.parse(cleaned);
  return decideVerdict(
    obj.is_relevant ?? 0.0,
    obj.is_noise ?? 1.0,
    obj.signal_score ?? 0.0,
    obj.topic ?? 'Other',
    rubric,
    providerUsed
  );
}

async function fetchJsonWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { ...options, signal: controller.signal });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${text.slice(0, 200)}`);
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

function formatPlatformLabel(platform) {
  if (String(platform || '').toLowerCase() === 'linkedin') return 'LinkedIn';
  return 'X';
}

export async function classifyWithJev(item, rubric, apiKey, escalatorFn = null) {
  const platformLabel = formatPlatformLabel(item.platform);
  const payload = {
    model: rubric.jevModel || 'jev-latest',
    state: `Platform: ${platformLabel} | Text: ${item.text}`,
    questions: {
      is_relevant: {
        type: 'noul',
        instructions: rubric.includeInstructions,
      },
      is_noise: {
        type: 'noul',
        instructions: rubric.excludeInstructions,
      },
      topic: {
        type: 'choice',
        criteria: rubric.topics,
      },
      signal: {
        type: 'score',
        criteria: rubric.signalCriteria,
      },
    },
  };

  const root = await fetchJsonWithTimeout('https://api.typesafe.ai/v1/systemone', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const answers = root?.answers;
  if (!answers || typeof answers !== 'object') {
    throw new Error('Malformed Jev response: missing answers');
  }

  const relevance = Number(answers.is_relevant?.noul ?? 0.0);
  const noise = Number(answers.is_noise?.noul ?? 1.0);
  const topic = String(answers.topic?.choice ?? 'Other');
  const signalScore = Number(answers.signal?.score ?? 0.0);

  const isBorderline =
    relevance >= Number(rubric.borderlineFloor) &&
    relevance < Number(rubric.minRelevance) &&
    noise <= Number(rubric.maxNoise);

  if (isBorderline && rubric.escalateBorderline && typeof escalatorFn === 'function') {
    return await escalatorFn(item, rubric);
  }

  return decideVerdict(relevance, noise, signalScore, topic, rubric, 'jev');
}

export async function classifyWithOpenRouter(item, rubric, apiKey) {
  const topicsList = Object.keys(rubric.topics || {}).sort().join(', ');
  const systemPrompt = [
    'You are a strict feed signal classifier. Return ONLY a JSON object with keys:',
    `- "is_relevant": number from 0.0 to 1.0 (matches: ${rubric.includeInstructions})`,
    `- "is_noise": number from 0.0 to 1.0 (matches: ${rubric.excludeInstructions})`,
    `- "topic": one of [${topicsList}]`,
    '- "signal_score": number from 0.0 (low filler) to 2.0 (deep technical insight)',
  ].join('\n');

  const platformLabel = formatPlatformLabel(item.platform);
  const payload = {
    model: rubric.openrouterModel || 'google/gemini-3.8-flash',
    temperature: 0.0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `Platform: ${platformLabel}\nText: ${item.text}` },
    ],
  };

  const root = await fetchJsonWithTimeout('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://signal-filter.local',
      'X-Title': 'Signal Filter',
    },
    body: JSON.stringify(payload),
  });

  const content = root?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new Error('Malformed OpenRouter response: missing choice content');
  }
  return parseLlmJsonVerdict(content, rubric, 'openrouter');
}

export async function classifyWithGemini(item, rubric, apiKey) {
  const platformLabel = formatPlatformLabel(item.platform);
  const topicsList = Object.keys(rubric.topics || {}).sort().join(', ');
  const prompt = [
    `Classify this ${platformLabel} feed item. Return ONLY JSON with:`,
    `{"is_relevant": 0.0-1.0, "is_noise": 0.0-1.0, "topic": one of [${topicsList}], "signal_score": 0.0-2.0}`,
    `Include criteria: ${rubric.includeInstructions}`,
    `Exclude criteria: ${rubric.excludeInstructions}`,
    `Item text: ${item.text}`,
  ].join('\n');

  const model = encodeURIComponent(rubric.geminiModel || 'gemini-3.8-flash');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const payload = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.0,
      responseMimeType: 'application/json',
    },
  };

  const root = await fetchJsonWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const text = root?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (typeof text !== 'string') {
    throw new Error('Malformed Gemini response: missing candidate text');
  }
  return parseLlmJsonVerdict(text, rubric, 'gemini');
}

export async function classifyItem(item, settings) {
  const keys = settings?.apiKeys || {};
  const rubric = settings?.rubric;

  const typesafeKey = (keys.typesafe || '').trim();
  const openrouterKey = (keys.openrouter || '').trim();
  const googleKey = (keys.google || '').trim();

  const openRouterFn = openrouterKey
    ? (it, r) => classifyWithOpenRouter(it, r, openrouterKey)
    : null;
  const geminiFn = googleKey
    ? (it, r) => classifyWithGemini(it, r, googleKey)
    : null;
  const escalatorFn = openRouterFn || geminiFn;
  const jevFn = typesafeKey
    ? (it, r) => classifyWithJev(it, r, typesafeKey, escalatorFn)
    : null;

  const byName = (name) => {
    switch (String(name || '').toLowerCase()) {
      case 'jev':
        return jevFn ? { name: 'jev', fn: jevFn } : null;
      case 'openrouter':
        return openRouterFn ? { name: 'openrouter', fn: openRouterFn } : null;
      case 'gemini':
      case 'gemini-flash':
        return geminiFn ? { name: 'gemini', fn: geminiFn } : null;
      default:
        return null;
    }
  };

  const candidates = [
    byName(rubric?.provider),
    byName(rubric?.fallbackProvider),
    byName('jev'),
    byName('openrouter'),
    byName('gemini'),
  ].filter(Boolean);

  const unique = [];
  const seen = new Set();
  for (const c of candidates) {
    if (!seen.has(c.name)) {
      seen.add(c.name);
      unique.push(c);
    }
  }

  if (unique.length === 0) {
    return {
      allow: true,
      topic: 'NoKey',
      relevanceProb: 0,
      noiseProb: 0,
      signalScore: 0,
      persistable: false,
      providerUsed: 'none',
      error: 'No API key configured',
    };
  }

  let lastErr = null;
  for (const candidate of unique) {
    try {
      return await candidate.fn(item, rubric);
    } catch (err) {
      lastErr = err;
      console.warn(`[Signal Filter] ${candidate.name} failed for ${item.id}:`, err?.message || err);
    }
  }

  return {
    allow: false,
    topic: 'Error',
    relevanceProb: 0,
    noiseProb: 1,
    signalScore: 0,
    persistable: false,
    providerUsed: 'error',
    error: String(lastErr?.message || lastErr || 'Classifier error'),
  };
}
