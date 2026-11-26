package com.focus.signalbrowser

import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.json.JSONArray
import org.json.JSONObject

class SignalBridge(
    private val webView: WebView,
    private val scope: CoroutineScope,
    private val cache: VerdictCache,
    private val classifier: ClassifierClient,
    private val rubric: CriteriaConfig,
    private val onStatsUpdate: (platform: String, kept: Int, hidden: Int, pending: Int) -> Unit,
) {
    private val semaphore = Semaphore(6)

    @JavascriptInterface
    fun logJs(msg: String) {
        Log.d(TAG, "[JS] $msg")
    }

    @JavascriptInterface
    fun onStats(platform: String, kept: Int, hidden: Int, pending: Int) {
        onStatsUpdate(platform, kept, hidden, pending)
    }

    @JavascriptInterface
    fun classifyBatch(jsonArrayStr: String) {
        val items = parseBatch(jsonArrayStr)
        if (items.isEmpty()) return
        Log.d(TAG, "classifyBatch received ${items.size} items (${items.first().platform})")

        scope.launch(Dispatchers.IO) {
            val cachedMap = cache.getBatch(items.map { it.id })
            val immediateResults = JSONArray()
            val misses = mutableListOf<FeedItem>()

            for (item in items) {
                val hit = cachedMap[item.id]
                if (hit != null) {
                    immediateResults.put(
                        JSONObject()
                            .put("id", hit.itemId)
                            .put("allow", hit.allow)
                            .put("topic", hit.topic)
                    )
                } else {
                    misses.add(item)
                }
            }

            if (immediateResults.length() > 0) {
                pushVerdicts(immediateResults)
            }

            for (item in misses) {
                launch {
                    semaphore.withPermit {
                        val verdict = classifier.classify(item, rubric)
                        Log.d(
                            TAG,
                            "${item.id} -> allow=${verdict.allow} topic=${verdict.topic} rel=${"%.2f".format(verdict.relevanceProb)} noise=${"%.2f".format(verdict.noiseProb)} sig=${"%.2f".format(verdict.signalScore)}"
                        )
                        if (verdict.persistable) {
                            cache.put(
                                CachedVerdict(
                                    itemId = item.id,
                                    platform = item.platform,
                                    allow = verdict.allow,
                                    topic = verdict.topic,
                                    relevanceProb = verdict.relevanceProb,
                                )
                            )
                        }
                        val single = JSONArray().put(
                            JSONObject()
                                .put("id", item.id)
                                .put("allow", verdict.allow)
                                .put("topic", verdict.topic)
                        )
                        pushVerdicts(single)
                    }
                }
            }
        }
    }

    private fun pushVerdicts(verdictsJson: JSONArray) {
        val js = "window.__applyVerdicts && window.__applyVerdicts($verdictsJson);"
        webView.post {
            webView.evaluateJavascript(js, null)
        }
    }

    private fun parseBatch(raw: String): List<FeedItem> {
        return try {
            val arr = JSONArray(raw)
            buildList(arr.length()) {
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val id = obj.optString("id").trim()
                    val platform = obj.optString("platform").trim()
                    val text = obj.optString("text").trim()
                    if (id.isNotEmpty() && text.isNotEmpty()) {
                        add(FeedItem(id = id, platform = platform, text = text))
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to parse classifyBatch JSON: ${e.message}")
            emptyList()
        }
    }

    companion object {
        private const val TAG = "SignalBridge"
    }
}
