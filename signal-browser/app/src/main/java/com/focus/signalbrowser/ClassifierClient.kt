package com.focus.signalbrowser

import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

data class FeedItem(
    val id: String,
    val platform: String,
    val text: String,
)

data class Verdict(
    val allow: Boolean,
    val topic: String,
    val relevanceProb: Double,
    val noiseProb: Double,
    val signalScore: Double,
    val persistable: Boolean = true,
)

interface ClassifierClient {
    suspend fun classify(item: FeedItem, rubric: CriteriaConfig): Verdict
}

private val sharedHttpClient: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(10, TimeUnit.SECONDS)
    .readTimeout(15, TimeUnit.SECONDS)
    .writeTimeout(10, TimeUnit.SECONDS)
    .build()

private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

private fun decideVerdict(
    relevance: Double,
    noise: Double,
    signalScore: Double,
    topic: String,
    rubric: CriteriaConfig,
): Verdict {
    val topicMatched = rubric.allowMatchingTopic && !topic.equals("Other", ignoreCase = true)
    val allow = when {
        noise > rubric.maxNoise -> false
        topicMatched && (relevance >= rubric.borderlineFloor || signalScore >= 0.15) -> true
        relevance >= rubric.minRelevance -> true
        signalScore >= rubric.minSignalScore -> true
        else -> false
    }
    return Verdict(
        allow = allow,
        topic = topic,
        relevanceProb = relevance,
        noiseProb = noise,
        signalScore = signalScore,
        persistable = true,
    )
}

class JevClassifierClient(
    private val apiKey: String,
    private val escalator: ClassifierClient? = null,
) : ClassifierClient {

    override suspend fun classify(item: FeedItem, rubric: CriteriaConfig): Verdict = withContext(Dispatchers.IO) {
        val platformLabel = if (item.platform == "yt") "YouTube" else "X"
        val topicCriteria = JSONObject()
        rubric.topics.forEach { (k, v) -> topicCriteria.put(k, v) }

        val signalCriteria = JSONArray()
        rubric.signalCriteria.forEach { signalCriteria.put(it) }

        val payload = JSONObject().apply {
            put("model", rubric.jevModel)
            put("state", "Platform: $platformLabel | Text: ${item.text}")
            put("questions", JSONObject().apply {
                put("is_relevant", JSONObject().apply {
                    put("type", "noul")
                    put("instructions", rubric.includeInstructions)
                })
                put("is_noise", JSONObject().apply {
                    put("type", "noul")
                    put("instructions", rubric.excludeInstructions)
                })
                put("topic", JSONObject().apply {
                    put("type", "choice")
                    put("criteria", topicCriteria)
                })
                put("signal", JSONObject().apply {
                    put("type", "score")
                    put("criteria", signalCriteria)
                })
            })
        }

        val request = Request.Builder()
            .url("https://api.typesafe.ai/v1/systemone")
            .header("Authorization", "Bearer $apiKey")
            .header("Content-Type", "application/json")
            .post(payload.toString().toRequestBody(JSON_MEDIA))
            .build()

        sharedHttpClient.newCall(request).execute().use { resp ->
            val bodyStr = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw IllegalStateException("Jev HTTP ${resp.code}: ${bodyStr.take(200)}")
            }
            val answers = JSONObject(bodyStr).getJSONObject("answers")
            val relevance = answers.optJSONObject("is_relevant")?.optDouble("noul", 0.0) ?: 0.0
            val noise = answers.optJSONObject("is_noise")?.optDouble("noul", 1.0) ?: 1.0
            val topic = answers.optJSONObject("topic")?.optString("choice", "Other") ?: "Other"
            val signalScore = answers.optJSONObject("signal")?.optDouble("score", 0.0) ?: 0.0

            val isBorderline = relevance in rubric.borderlineFloor..<rubric.minRelevance && noise <= rubric.maxNoise
            if (isBorderline && rubric.escalateBorderline && escalator != null) {
                return@withContext escalator.classify(item, rubric)
            }
            decideVerdict(relevance, noise, signalScore, topic, rubric)
        }
    }
}

class OpenRouterClassifierClient(
    private val apiKey: String,
) : ClassifierClient {

    override suspend fun classify(item: FeedItem, rubric: CriteriaConfig): Verdict = withContext(Dispatchers.IO) {
        val platformLabel = if (item.platform == "yt") "YouTube" else "X"
        val topicsList = rubric.topics.keys.joinToString(", ")

        val systemPrompt = """
            You are a strict feed signal classifier. Return ONLY a JSON object with keys:
            - "is_relevant": number from 0.0 to 1.0 (matches: ${rubric.includeInstructions})
            - "is_noise": number from 0.0 to 1.0 (matches: ${rubric.excludeInstructions})
            - "topic": one of [$topicsList]
            - "signal_score": number from 0.0 (low filler) to 2.0 (deep technical insight)
        """.trimIndent()

        val payload = JSONObject().apply {
            put("model", rubric.openrouterModel)
            put("temperature", 0.0)
            put("response_format", JSONObject().put("type", "json_object"))
            put("messages", JSONArray().apply {
                put(JSONObject().put("role", "system").put("content", systemPrompt))
                put(JSONObject().put("role", "user").put("content", "Platform: $platformLabel\nText: ${item.text}"))
            })
        }

        val request = Request.Builder()
            .url("https://openrouter.ai/api/v1/chat/completions")
            .header("Authorization", "Bearer $apiKey")
            .header("Content-Type", "application/json")
            .header("HTTP-Referer", "https://signalbrowser.local")
            .header("X-Title", "SignalBrowser")
            .post(payload.toString().toRequestBody(JSON_MEDIA))
            .build()

        sharedHttpClient.newCall(request).execute().use { resp ->
            val bodyStr = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw IllegalStateException("OpenRouter HTTP ${resp.code}: ${bodyStr.take(200)}")
            }
            val content = JSONObject(bodyStr)
                .getJSONArray("choices")
                .getJSONObject(0)
                .getJSONObject("message")
                .getString("content")
            parseLlmJsonVerdict(content, rubric)
        }
    }
}

class GeminiFlashClassifierClient(
    private val apiKey: String,
) : ClassifierClient {

    override suspend fun classify(item: FeedItem, rubric: CriteriaConfig): Verdict = withContext(Dispatchers.IO) {
        val platformLabel = if (item.platform == "yt") "YouTube" else "X"
        val topicsList = rubric.topics.keys.joinToString(", ")
        val prompt = """
            Classify this $platformLabel feed item. Return ONLY JSON with:
            {"is_relevant": 0.0-1.0, "is_noise": 0.0-1.0, "topic": one of [$topicsList], "signal_score": 0.0-2.0}
            Include criteria: ${rubric.includeInstructions}
            Exclude criteria: ${rubric.excludeInstructions}
            Item text: ${item.text}
        """.trimIndent()

        val payload = JSONObject().apply {
            put("contents", JSONArray().put(
                JSONObject().put("parts", JSONArray().put(JSONObject().put("text", prompt)))
            ))
            put("generationConfig", JSONObject().apply {
                put("temperature", 0.0)
                put("responseMimeType", "application/json")
            })
        }

        val url = "https://generativelanguage.googleapis.com/v1beta/models/${rubric.geminiModel}:generateContent?key=$apiKey"
        val request = Request.Builder()
            .url(url)
            .header("Content-Type", "application/json")
            .post(payload.toString().toRequestBody(JSON_MEDIA))
            .build()

        sharedHttpClient.newCall(request).execute().use { resp ->
            val bodyStr = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw IllegalStateException("Gemini HTTP ${resp.code}: ${bodyStr.take(200)}")
            }
            val text = JSONObject(bodyStr)
                .getJSONArray("candidates")
                .getJSONObject(0)
                .getJSONObject("content")
                .getJSONArray("parts")
                .getJSONObject(0)
                .getString("text")
            parseLlmJsonVerdict(text, rubric)
        }
    }
}

private fun parseLlmJsonVerdict(rawText: String, rubric: CriteriaConfig): Verdict {
    val cleaned = rawText.trim()
        .removePrefix("```json")
        .removePrefix("```")
        .removeSuffix("```")
        .trim()
    val obj = JSONObject(cleaned)
    val relevance = obj.optDouble("is_relevant", 0.0)
    val noise = obj.optDouble("is_noise", 1.0)
    val topic = obj.optString("topic", "Other")
    val signalScore = obj.optDouble("signal_score", 0.0)
    return decideVerdict(relevance, noise, signalScore, topic, rubric)
}

class ResilientClassifierClient(
    private val primary: ClassifierClient,
    private val fallback: ClassifierClient?,
) : ClassifierClient {
    override suspend fun classify(item: FeedItem, rubric: CriteriaConfig): Verdict {
        return try {
            primary.classify(item, rubric)
        } catch (e: Exception) {
            Log.w(TAG, "Primary classifier failed for ${item.id}: ${e.message}")
            if (fallback != null) {
                try {
                    fallback.classify(item, rubric)
                } catch (e2: Exception) {
                    Log.e(TAG, "Fallback classifier failed for ${item.id}: ${e2.message}")
                    Verdict(allow = false, topic = "Error", relevanceProb = 0.0, noiseProb = 1.0, signalScore = 0.0, persistable = false)
                }
            } else {
                Verdict(allow = false, topic = "Error", relevanceProb = 0.0, noiseProb = 1.0, signalScore = 0.0, persistable = false)
            }
        }
    }

    companion object {
        private const val TAG = "SignalClassifier"

        fun create(rubric: CriteriaConfig): ClassifierClient {
            val openRouter = BuildConfig.OPENROUTER_API_KEY.takeIf { it.isNotBlank() }?.let { OpenRouterClassifierClient(it) }
            val gemini = BuildConfig.GOOGLE_API_KEY.takeIf { it.isNotBlank() }?.let { GeminiFlashClassifierClient(it) }
            val escalator = openRouter ?: gemini
            val jev = BuildConfig.TYPESAFE_API_KEY.takeIf { it.isNotBlank() }?.let { JevClassifierClient(it, escalator) }

            fun resolve(name: String): ClassifierClient? = when (name.lowercase()) {
                "jev" -> jev
                "openrouter" -> openRouter
                "gemini", "gemini-flash" -> gemini
                else -> null
            }

            val primary = resolve(rubric.provider) ?: jev ?: openRouter ?: gemini
                ?: error("No API key configured in .env (TYPESAFE_API_KEY, OPENROUTER_API_KEY, or GOOGLE_API_KEY)")
            val fallback = resolve(rubric.fallbackProvider)?.takeIf { it !== primary }
                ?: listOfNotNull(openRouter, gemini, jev).firstOrNull { it !== primary }

            return ResilientClassifierClient(primary, fallback)
        }
    }
}
