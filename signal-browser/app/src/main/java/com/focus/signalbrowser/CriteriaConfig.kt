package com.focus.signalbrowser

import android.content.Context
import org.json.JSONObject
import java.security.MessageDigest

data class CriteriaConfig(
    val provider: String,
    val fallbackProvider: String,
    val jevModel: String,
    val openrouterModel: String,
    val geminiModel: String,
    val minRelevance: Double,
    val borderlineFloor: Double,
    val maxNoise: Double,
    val minSignalScore: Double,
    val allowMatchingTopic: Boolean,
    val escalateBorderline: Boolean,
    val showTopicBadge: Boolean,
    val topics: Map<String, String>,
    val signalCriteria: List<String>,
    val includeInstructions: String,
    val excludeInstructions: String,
    val configHash: String,
) {
    companion object {
        fun loadFromAssets(context: Context): CriteriaConfig {
            val raw = context.assets.open("criteria.json").bufferedReader().use { it.readText() }
            val hash = MessageDigest.getInstance("SHA-256")
                .digest(raw.toByteArray())
                .joinToString("") { "%02x".format(it) }
                .take(16)

            val root = JSONObject(raw)
            val thresholds = root.optJSONObject("thresholds") ?: JSONObject()

            val topicsMap = linkedMapOf<String, String>()
            val topicsObj = root.optJSONObject("topics")
            if (topicsObj != null) {
                val keys = topicsObj.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    topicsMap[k] = topicsObj.optString(k, k)
                }
            } else {
                val topicsArr = root.optJSONArray("topics")
                if (topicsArr != null) {
                    for (i in 0 until topicsArr.length()) {
                        val t = topicsArr.optString(i)
                        if (t.isNotBlank()) topicsMap[t] = t
                    }
                }
            }
            if (topicsMap.isEmpty()) {
                topicsMap["AI"] = "Artificial intelligence and machine learning"
                topicsMap["Science"] = "Science and mathematics"
                topicsMap["Research"] = "Research papers and experiments"
                topicsMap["Tech"] = "Software engineering and systems"
                topicsMap["Other"] = "Everything else"
            }

            val signalList = mutableListOf<String>()
            val signalArr = root.optJSONArray("signal_criteria")
            if (signalArr != null) {
                for (i in 0 until signalArr.length()) {
                    signalList.add(signalArr.getString(i))
                }
            }
            if (signalList.isEmpty()) {
                signalList.addAll(
                    listOf(
                        "Low signal, superficial, clickbait or filler",
                        "Medium signal, informative summary or substantive discussion",
                        "High signal, deep technical insight or primary research"
                    )
                )
            }

            return CriteriaConfig(
                provider = root.optString("provider", "jev"),
                fallbackProvider = root.optString("fallback_provider", "openrouter"),
                jevModel = root.optString("jev_model", "jev-latest"),
                openrouterModel = root.optString("openrouter_model", "google/gemini-3.8-flash"),
                geminiModel = root.optString("gemini_model", "gemini-3.8-flash"),
                minRelevance = thresholds.optDouble("min_relevance", 0.20),
                borderlineFloor = thresholds.optDouble("borderline_floor", 0.10),
                maxNoise = thresholds.optDouble("max_noise", 0.55),
                minSignalScore = thresholds.optDouble("min_signal_score", 0.40),
                allowMatchingTopic = thresholds.optBoolean("allow_matching_topic", true),
                escalateBorderline = thresholds.optBoolean("escalate_borderline", false),
                showTopicBadge = root.optBoolean("show_topic_badge", false),
                topics = topicsMap,
                signalCriteria = signalList,
                includeInstructions = root.optString(
                    "include_instructions",
                    "AI, machine learning, science, research, software engineering, tech news, or educational content"
                ),
                excludeInstructions = root.optString(
                    "exclude_instructions",
                    "Drama, politics, ragebait, memes, clickbait, or shallow engagement farming"
                ),
                configHash = hash,
            )
        }
    }
}
