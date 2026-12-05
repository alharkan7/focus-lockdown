package com.focus.signalbrowser

import android.net.Uri
import android.util.Log

object DomainFence {

    private const val TAG = "DomainFence"

    private val exactAllowedHosts = setOf(
        "x.com",
        "mobile.x.com",
        "www.x.com",
        "auth.x.com",
        "api.x.com",
        "twitter.com",
        "mobile.twitter.com",
        "www.twitter.com",
        "api.twitter.com",
        "m.youtube.com",
        "youtube.com",
        "www.youtube.com",
        "youtu.be",
        "accounts.google.com",
        "accounts.youtube.com",
        "myaccount.google.com",
        "gds.google.com",
        "consent.google.com",
        "consent.youtube.com",
        "ogs.google.com",
        "passwords.google.com",
        "appleid.apple.com",
        "challenges.cloudflare.com",
    )

    private val allowedHostSuffixes = listOf(
        ".x.com",
        ".twitter.com",
        ".youtube.com",
        ".arkoselabs.com",
        ".funcaptcha.com",
    )

    private val blockedPathsOnAllowedHosts = listOf(
        "/i/grok",
        "/i/immersive_media_viewer",
        "/i/videos",
        "/shorts",
    )

    private fun isGoogleAuthHost(host: String, path: String): Boolean {
        // Regional Google sign-in redirects (e.g., accounts.google.co.id, accounts.google.co.uk)
        if (host.startsWith("accounts.google.")) return true
        if (host.startsWith("consent.google.")) return true
        if (host.startsWith("myaccount.google.")) return true
        // Main google.* hosts used transiently during Google 2FA / SetSID / CheckCookie handshakes
        if (host == "google.com" || host == "www.google.com" || host.startsWith("www.google.")) {
            val p = path.lowercase()
            if (p.startsWith("/accounts") ||
                p.startsWith("/servicelogin") ||
                p.startsWith("/checkcookie") ||
                p.startsWith("/setsid") ||
                p.startsWith("/signin") ||
                p.startsWith("/intl/") ||
                p == "/" ||
                p.isEmpty()
            ) {
                return true
            }
        }
        return false
    }

    fun isAllowedInsideWebView(uri: Uri?): Boolean {
        if (uri == null) return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme == "about" || scheme == "blob" || scheme == "data" || scheme == "javascript") return true
        if (scheme != "https" && scheme != "http") {
            Log.d(TAG, "Block non-http scheme: $uri")
            return false
        }

        val host = uri.host?.lowercase() ?: return false
        val path = uri.path?.lowercase().orEmpty()

        val hostAllowed = host in exactAllowedHosts ||
            allowedHostSuffixes.any { host.endsWith(it) } ||
            isGoogleAuthHost(host, path)

        if (!hostAllowed) {
            Log.d(TAG, "External handoff host=$host uri=$uri")
            return false
        }

        if (blockedPathsOnAllowedHosts.any { path == it || path.startsWith("$it/") }) {
            Log.d(TAG, "Blocked distraction path: $uri")
            return false
        }
        return true
    }

    fun isBlockedDistractionPath(uri: Uri?): Boolean {
        val path = uri?.path?.lowercase().orEmpty()
        return blockedPathsOnAllowedHosts.any { path == it || path.startsWith("$it/") }
    }

    fun isInternalRedirectToKeepInApp(uri: Uri?): Boolean {
        val scheme = uri?.scheme?.lowercase() ?: return false
        // Block intent:// or vnd.youtube:// deep links that try to kick out to official apps / Chrome
        return scheme == "intent" || scheme == "vnd.youtube" || scheme == "twitter"
    }
}
