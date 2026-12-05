package com.focus.lisignal;

import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;

final class SignalClassifierClient {
    private static final String TAG = "LiSignalFilter";
    private static final int CONNECT_TIMEOUT_MS = 6000;
    private static final int READ_TIMEOUT_MS = 10000;

    static final class Verdict {
        final boolean allow;
        final String topic;
        final double relevanceProb;
        final double noiseProb;
        final double signalScore;
        final boolean persistable;
        final String provider;

        Verdict(boolean allow, String topic, double relevanceProb, double noiseProb, double signalScore, boolean persistable, String provider) {
            this.allow = allow;
            this.topic = topic != null ? topic : "Other";
            this.relevanceProb = relevanceProb;
            this.noiseProb = noiseProb;
            this.signalScore = signalScore;
            this.persistable = persistable;
            this.provider = provider;
        }
    }

    static boolean hasAnyKey() {
        return !isBlank(SignalConfig.TYPESAFE_API_KEY)
                || !isBlank(SignalConfig.OPENROUTER_API_KEY)
                || !isBlank(SignalConfig.GOOGLE_API_KEY);
    }

    static Verdict classify(String postId, String text) {
        if (!hasAnyKey()) {
            return new Verdict(true, "NoKey", 0.0, 0.0, 0.0, false, "none");
        }

        List<String> order = buildProviderOrder();
        for (String provider : order) {
            try {
                if ("jev".equals(provider)) {
                    return classifyWithJev(text);
                } else if ("openrouter".equals(provider)) {
                    return classifyWithOpenRouter(text);
                } else if ("gemini".equals(provider)) {
                    return classifyWithGemini(text);
                }
            } catch (Throwable t) {
                Log.w(TAG, "Provider " + provider + " failed for " + postId + ": " + t.getMessage());
            }
        }
        // Fail-open without persisting when offline or all providers fail
        return new Verdict(true, "Error", 0.0, 0.0, 0.0, false, "error");
    }

    private static List<String> buildProviderOrder() {
        LinkedHashSet<String> set = new LinkedHashSet<>();
        addIfAvailable(set, SignalConfig.PROVIDER);
        addIfAvailable(set, SignalConfig.FALLBACK_PROVIDER);
        addIfAvailable(set, "jev");
        addIfAvailable(set, "openrouter");
        addIfAvailable(set, "gemini");
        return new ArrayList<>(set);
    }

    private static void addIfAvailable(LinkedHashSet<String> set, String raw) {
        if (raw == null) return;
        String p = raw.trim().toLowerCase(Locale.ROOT);
        if ("jev".equals(p) && !isBlank(SignalConfig.TYPESAFE_API_KEY)) {
            set.add("jev");
        } else if ("openrouter".equals(p) && !isBlank(SignalConfig.OPENROUTER_API_KEY)) {
            set.add("openrouter");
        } else if (("gemini".equals(p) || "gemini-flash".equals(p)) && !isBlank(SignalConfig.GOOGLE_API_KEY)) {
            set.add("gemini");
        }
    }

    private static Verdict classifyWithJev(String text) throws Exception {
        JSONObject topicCriteria = new JSONObject();
        for (Map.Entry<String, String> entry : SignalConfig.TOPICS.entrySet()) {
            topicCriteria.put(entry.getKey(), entry.getValue());
        }
        JSONArray signalCriteria = new JSONArray();
        for (String level : SignalConfig.SIGNAL_CRITERIA) {
            signalCriteria.put(level);
        }

        JSONObject questions = new JSONObject();
        questions.put("is_relevant", new JSONObject()
                .put("type", "noul")
                .put("instructions", SignalConfig.INCLUDE_INSTRUCTIONS));
        questions.put("is_noise", new JSONObject()
                .put("type", "noul")
                .put("instructions", SignalConfig.EXCLUDE_INSTRUCTIONS));
        questions.put("topic", new JSONObject()
                .put("type", "choice")
                .put("criteria", topicCriteria));
        questions.put("signal", new JSONObject()
                .put("type", "score")
                .put("criteria", signalCriteria));

        JSONObject payload = new JSONObject();
        payload.put("model", SignalConfig.JEV_MODEL);
        payload.put("state", "Platform: LinkedIn | Text: " + text);
        payload.put("questions", questions);

        String body = postJson(
                "https://api.typesafe.ai/v1/systemone",
                payload.toString(),
                "Bearer " + SignalConfig.TYPESAFE_API_KEY,
                null
        );

        JSONObject answers = new JSONObject(body).getJSONObject("answers");
        double relevance = answers.optJSONObject("is_relevant") != null
                ? answers.optJSONObject("is_relevant").optDouble("noul", 0.0) : 0.0;
        double noise = answers.optJSONObject("is_noise") != null
                ? answers.optJSONObject("is_noise").optDouble("noul", 1.0) : 1.0;
        String topic = answers.optJSONObject("topic") != null
                ? answers.optJSONObject("topic").optString("choice", "Other") : "Other";
        double signalScore = answers.optJSONObject("signal") != null
                ? answers.optJSONObject("signal").optDouble("score", 0.0) : 0.0;

        boolean borderline = relevance >= SignalConfig.BORDERLINE_FLOOR
                && relevance < SignalConfig.MIN_RELEVANCE
                && noise <= SignalConfig.MAX_NOISE;
        if (borderline && SignalConfig.ESCALATE_BORDERLINE) {
            if (!isBlank(SignalConfig.OPENROUTER_API_KEY)) {
                return classifyWithOpenRouter(text);
            } else if (!isBlank(SignalConfig.GOOGLE_API_KEY)) {
                return classifyWithGemini(text);
            }
        }
        return decideVerdict(relevance, noise, signalScore, topic, "jev");
    }

    private static Verdict classifyWithOpenRouter(String text) throws Exception {
        String topicsList = String.join(", ", SignalConfig.TOPICS.keySet());
        String systemPrompt = "You are a strict feed signal classifier. Return ONLY a JSON object with keys:\n"
                + "- \"is_relevant\": number from 0.0 to 1.0 (matches: " + SignalConfig.INCLUDE_INSTRUCTIONS + ")\n"
                + "- \"is_noise\": number from 0.0 to 1.0 (matches: " + SignalConfig.EXCLUDE_INSTRUCTIONS + ")\n"
                + "- \"topic\": one of [" + topicsList + "]\n"
                + "- \"signal_score\": number from 0.0 (low filler) to 2.0 (deep technical insight)";

        JSONArray messages = new JSONArray();
        messages.put(new JSONObject().put("role", "system").put("content", systemPrompt));
        messages.put(new JSONObject().put("role", "user").put("content", "Platform: LinkedIn\nText: " + text));

        JSONObject payload = new JSONObject();
        payload.put("model", SignalConfig.OPENROUTER_MODEL);
        payload.put("temperature", 0.0);
        payload.put("response_format", new JSONObject().put("type", "json_object"));
        payload.put("messages", messages);

        String body = postJson(
                "https://openrouter.ai/api/v1/chat/completions",
                payload.toString(),
                "Bearer " + SignalConfig.OPENROUTER_API_KEY,
                "LinkedInSignalFilter"
        );

        String content = new JSONObject(body)
                .getJSONArray("choices")
                .getJSONObject(0)
                .getJSONObject("message")
                .getString("content");
        return parseLlmJsonVerdict(content, "openrouter");
    }

    private static Verdict classifyWithGemini(String text) throws Exception {
        String topicsList = String.join(", ", SignalConfig.TOPICS.keySet());
        String prompt = "Classify this LinkedIn feed item. Return ONLY JSON with:\n"
                + "{\"is_relevant\": 0.0-1.0, \"is_noise\": 0.0-1.0, \"topic\": one of [" + topicsList + "], \"signal_score\": 0.0-2.0}\n"
                + "Include criteria: " + SignalConfig.INCLUDE_INSTRUCTIONS + "\n"
                + "Exclude criteria: " + SignalConfig.EXCLUDE_INSTRUCTIONS + "\n"
                + "Item text: " + text;

        JSONObject payload = new JSONObject();
        payload.put("contents", new JSONArray().put(
                new JSONObject().put("parts", new JSONArray().put(new JSONObject().put("text", prompt)))
        ));
        payload.put("generationConfig", new JSONObject()
                .put("temperature", 0.0)
                .put("responseMimeType", "application/json"));

        String url = "https://generativelanguage.googleapis.com/v1beta/models/"
                + URLEncoder.encode(SignalConfig.GEMINI_MODEL, "UTF-8")
                + ":generateContent?key="
                + URLEncoder.encode(SignalConfig.GOOGLE_API_KEY, "UTF-8");

        String body = postJson(url, payload.toString(), null, null);
        String content = new JSONObject(body)
                .getJSONArray("candidates")
                .getJSONObject(0)
                .getJSONObject("content")
                .getJSONArray("parts")
                .getJSONObject(0)
                .getString("text");
        return parseLlmJsonVerdict(content, "gemini");
    }

    private static Verdict parseLlmJsonVerdict(String rawText, String provider) throws Exception {
        String cleaned = rawText != null ? rawText.trim() : "";
        if (cleaned.startsWith("```json")) cleaned = cleaned.substring(7);
        if (cleaned.startsWith("```")) cleaned = cleaned.substring(3);
        if (cleaned.endsWith("```")) cleaned = cleaned.substring(0, cleaned.length() - 3);
        cleaned = cleaned.trim();

        JSONObject obj = new JSONObject(cleaned);
        double relevance = obj.optDouble("is_relevant", 0.0);
        double noise = obj.optDouble("is_noise", 1.0);
        String topic = obj.optString("topic", "Other");
        double signalScore = obj.optDouble("signal_score", 0.0);
        return decideVerdict(relevance, noise, signalScore, topic, provider);
    }

    private static Verdict decideVerdict(double relevance, double noise, double signalScore, String topic, String provider) {
        String safeTopic = (topic != null && !topic.trim().isEmpty()) ? topic.trim() : "Other";
        boolean topicMatched = SignalConfig.ALLOW_MATCHING_TOPIC && !"other".equalsIgnoreCase(safeTopic);
        double highSignalFloor = Math.max(SignalConfig.MIN_SIGNAL_SCORE, 1.45);
        double minBodySignal = 0.35;
        boolean allow;
        if (noise > SignalConfig.MAX_NOISE) {
            allow = false;
        } else if (signalScore < minBodySignal) {
            allow = false;
        } else if (relevance >= SignalConfig.MIN_RELEVANCE) {
            allow = true;
        } else if (topicMatched && relevance >= SignalConfig.BORDERLINE_FLOOR) {
            allow = true;
        } else if (signalScore >= highSignalFloor) {
            allow = true;
        } else {
            allow = false;
        }
        return new Verdict(allow, safeTopic, relevance, noise, signalScore, true, provider);
    }

    private static String postJson(String urlStr, String jsonBody, String authHeader, String xTitle) throws Exception {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            if (authHeader != null) {
                conn.setRequestProperty("Authorization", authHeader);
            }
            if (xTitle != null) {
                conn.setRequestProperty("HTTP-Referer", "https://linkedin-signal-filter.local");
                conn.setRequestProperty("X-Title", xTitle);
            }

            byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }

            int code = conn.getResponseCode();
            InputStream stream = (code >= 200 && code < 300) ? conn.getInputStream() : conn.getErrorStream();
            String respBody = readStream(stream);
            if (code < 200 || code >= 300) {
                throw new IllegalStateException("HTTP " + code + ": " + respBody.substring(0, Math.min(200, respBody.length())));
            }
            return respBody;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String readStream(InputStream stream) throws Exception {
        if (stream == null) return "";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                sb.append(line);
            }
        }
        return sb.toString();
    }

    private static boolean isBlank(String s) {
        return s == null || s.trim().isEmpty();
    }
}
