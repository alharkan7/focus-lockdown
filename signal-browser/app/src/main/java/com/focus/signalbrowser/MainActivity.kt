package com.focus.signalbrowser

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {

    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private lateinit var webContainer: FrameLayout
    private lateinit var fullscreenContainer: FrameLayout
    private lateinit var pageProgress: ProgressBar
    private lateinit var tabX: TextView
    private lateinit var tabYoutube: TextView
    private lateinit var filterStatus: TextView

    private lateinit var xWebView: WebView
    private lateinit var ytWebView: WebView

    private lateinit var injectScript: String
    private lateinit var verdictCache: VerdictCache
    private lateinit var criteriaConfig: CriteriaConfig
    private lateinit var classifierClient: ClassifierClient

    private var activeTab: Tab = Tab.X
    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null

    private val statsByPlatform = mutableMapOf(
        "x" to Triple(0, 0, 0),
        "yt" to Triple(0, 0, 0),
    )

    private enum class Tab { X, YOUTUBE }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }
        setContentView(R.layout.activity_main)

        webContainer = findViewById(R.id.webContainer)
        fullscreenContainer = findViewById(R.id.fullscreenContainer)
        pageProgress = findViewById(R.id.pageProgress)
        tabX = findViewById(R.id.tabX)
        tabYoutube = findViewById(R.id.tabYoutube)
        filterStatus = findViewById(R.id.filterStatus)

        criteriaConfig = CriteriaConfig.loadFromAssets(this)
        val rawInject = assets.open("inject.js").bufferedReader().use { it.readText() }
        injectScript = "window.__SB_SHOW_BADGE = ${criteriaConfig.showTopicBadge};\n$rawInject"
        verdictCache = VerdictCache(this)
        classifierClient = ResilientClassifierClient.create(criteriaConfig)

        appScope.launch {
            val prefs = getSharedPreferences("sb_meta", MODE_PRIVATE)
            val prevHash = prefs.getString("criteria_hash", null)
            if (prevHash != criteriaConfig.configHash) {
                verdictCache.clearAll()
                prefs.edit().putString("criteria_hash", criteriaConfig.configHash).apply()
            } else {
                verdictCache.pruneOlderThanDays(30)
            }
        }

        xWebView = createConfiguredWebView(URL_X)
        ytWebView = createConfiguredWebView(URL_YOUTUBE)

        val matchParent = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )
        webContainer.addView(xWebView, matchParent)
        webContainer.addView(ytWebView, matchParent)

        tabX.setOnClickListener { switchTab(Tab.X) }
        tabYoutube.setOnClickListener { switchTab(Tab.YOUTUBE) }

        tabX.setOnLongClickListener {
            xWebView.reload()
            true
        }
        tabYoutube.setOnLongClickListener {
            ytWebView.reload()
            true
        }

        switchTab(Tab.X)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (customView != null) {
                    exitFullscreen()
                    return
                }
                val current = currentWebView()
                if (current.canGoBack()) {
                    current.goBack()
                } else {
                    moveTaskToBack(true)
                }
            }
        })
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createConfiguredWebView(initialUrl: String): WebView {
        val webView = WebView(this)
        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.setSupportMultipleWindows(false)
        // Strip "; wv" marker so Google OAuth sign-in succeeds cleanly inside WebView
        settings.userAgentString = settings.userAgentString.replace("; wv)", ")")

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)

        val bridge = SignalBridge(
            webView = webView,
            scope = appScope,
            cache = verdictCache,
            classifier = classifierClient,
            rubric = criteriaConfig,
            onStatsUpdate = { platform, kept, hidden, pending ->
                statsByPlatform[platform] = Triple(kept, hidden, pending)
                runOnUiThread { renderStatus() }
            },
        )
        webView.addJavascriptInterface(bridge, "SignalBridge")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                if (DomainFence.isInternalRedirectToKeepInApp(uri)) {
                    return true
                }
                if (DomainFence.isAllowedInsideWebView(uri)) {
                    return false
                }
                if (DomainFence.isBlockedDistractionPath(uri)) {
                    return true
                }
                openExternally(uri)
                return true
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                view.evaluateJavascript(injectScript, null)
            }

            override fun onPageCommitVisible(view: WebView, url: String?) {
                super.onPageCommitVisible(view, url)
                view.evaluateJavascript(injectScript, null)
            }

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                view.evaluateJavascript(injectScript, null)
                CookieManager.getInstance().flush()
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                if (view !== currentWebView()) return
                if (newProgress in 1..99) {
                    pageProgress.visibility = View.VISIBLE
                    pageProgress.progress = newProgress
                } else {
                    pageProgress.visibility = View.GONE
                }
            }

            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                if (customView != null) {
                    callback.onCustomViewHidden()
                    return
                }
                customView = view
                customViewCallback = callback
                fullscreenContainer.addView(
                    view,
                    FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )
                )
                fullscreenContainer.visibility = View.VISIBLE
            }

            override fun onHideCustomView() {
                exitFullscreen()
            }
        }

        webView.loadUrl(initialUrl)
        return webView
    }

    private fun switchTab(tab: Tab) {
        activeTab = tab
        val isX = tab == Tab.X
        xWebView.visibility = if (isX) View.VISIBLE else View.GONE
        ytWebView.visibility = if (isX) View.GONE else View.VISIBLE

        val activeColor = ContextCompat.getColor(this, R.color.accent_blue)
        val mutedColor = ContextCompat.getColor(this, R.color.text_muted)
        tabX.setTextColor(if (isX) activeColor else mutedColor)
        tabYoutube.setTextColor(if (isX) mutedColor else activeColor)
        pageProgress.visibility = View.GONE
        renderStatus()
    }

    private fun renderStatus() {
        val key = if (activeTab == Tab.X) "x" else "yt"
        val (kept, hidden, pending) = statsByPlatform[key] ?: Triple(0, 0, 0)
        filterStatus.text = if (pending > 0) {
            "$kept ✓ · $hidden ✕ · $pending…"
        } else {
            "$kept ✓ · $hidden ✕"
        }
    }

    private fun currentWebView(): WebView = if (activeTab == Tab.X) xWebView else ytWebView

    private fun exitFullscreen() {
        customView?.let { fullscreenContainer.removeView(it) }
        customView = null
        customViewCallback?.onCustomViewHidden()
        customViewCallback = null
        fullscreenContainer.visibility = View.GONE
    }

    private fun openExternally(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
            // No handler available
        }
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onDestroy() {
        appScope.cancel()
        xWebView.destroy()
        ytWebView.destroy()
        verdictCache.close()
        super.onDestroy()
    }

    companion object {
        private const val URL_X = "https://x.com/home"
        private const val URL_YOUTUBE = "https://m.youtube.com/"
    }
}
