# Implementation Plan: Xiaomi HyperOS Lockdown & Filtered WebView APK (`SignalBrowser`)

> **Purpose:** Machine- and human-readable engineering spec designed to be executed on a **MacBook** connected via ADB to a **Xiaomi Android phone running HyperOS**. All external pricing, API limits, and platform details are verified as of November 2026.

## 1. Architecture Summary & Design Decisions

This system blocks all distracting access to X/Twitter, Instagram, TikTok, YouTube, sideloaded/modded APKs, and unmanaged browsers on Xiaomi HyperOS **without unlocking the bootloader or rooting**, while preserving selective, AI-screened access to your real logged-in **X "For You"** and **YouTube Home** feeds.

- **Zero-server design ($0/mo hosting):** No VPS, Vercel backend, Redis queue, or cloud Chrome VM. Everything runs locally on the Xiaomi phone + MacBook ADB CLI, calling only the classification API.
- **2-APK architecture (not 1, not 3):**
  1. **APK 1 — Blocker (Device Owner DPC + Local Filter VPN):** Handles OS-level lockdown (blocking sideloading, hiding official apps, enforcing Chrome policies, and running the per-app lockdown VPN). Can be an existing open-source DPC like [OwnDroid](https://github.com/BinTianqi/OwnDroid) or a minimal headless Kotlin DPC. Installed once and rarely modified.
  2. **APK 2 — Consumption App (`SignalBrowser`, package `com.focus.signalbrowser`):** One single custom Kotlin WebView APK with **two UI tabs** — **X** (`x.com`) and **YouTube** (`m.youtube.com`). Both tabs share the same WebView engine, JS/CSS injection pipeline, Jev classifier adapter, local SQLite verdict cache, and the single VPN exemption.
- **Why 2 APKs instead of 1:** X and YouTube periodically change web DOM/CSS selectors, requiring quick rebuilds of `SignalBrowser`. Keeping it separate from the privileged Device Owner app guarantees a UI bug or rebuild never risks breaking or re-enrolling Device Owner on HyperOS.
- **Why WebView APK instead of a web PWA or YouTube/X APIs:**
  - A web PWA cannot wrap `x.com` due to browser Same-Origin Policy and framing headers.
  - Official X API v2 is pay-per-use at **$0.005/post read** ($5 per 1,000 posts) ([Outstand](https://www.outstand.so/blog/x-api-pricing)) and does not expose your ranked "For You" feed.
  - Free YouTube Data API v3 deprecated `activities.list(home=true)` and does not expose personalized Home recommendations or watch history ([Stack Overflow](https://stackoverflow.com/questions/80015526/youtube-data-api-v3-how-to-list-my-subscriptions-feed-while-excluding-videos-i)).
  - A native Android WebView runs directly on your phone's residential/cellular IP using your real logged-in session, avoiding datacenter IP blocks and scraping VMs.

```text
[Control Plane — MacBook over USB/Wireless ADB]
  MacBook CLI (blocklist.yaml + criteria.yaml)
        │
        ▼
  Device Owner DPC (APK 1) ──► Seals all other apps, APKs, Chrome, Mi Browser
        │
        └─► Always-On Lockdown VPN (exempts ONLY com.focus.signalbrowser)

[Runtime Plane — On Xiaomi Phone]
  x.com & m.youtube.com (Real logged-in feeds)
        │
        ▼
  SignalBrowser WebView APK (APK 2: X tab + YouTube tab)
        │  ├──► Local SQLite Verdict Cache (<2 ms hit)
        │  └──► Jev System-1 API (70–500 ms verdict, $0.042/M input tokens)
```

---

## 2. Phase 1: Xiaomi HyperOS Device Owner Lockdown & Per-App VPN Routing

### 2.1 One-Time HyperOS Device Owner Enrollment

On Xiaomi HyperOS, `adb shell dpm set-device-owner` fails on a live device if any Google or Mi Account is signed in, if Dual Apps (`User 999`) exist, or if **USB debugging (Security settings)** is disabled ([DEV Community](https://dev.to/lag_lagendary/bypass-xiaomi-hyperos-restrictions-how-to-make-dhizuku-a-device-owner-via-qr-code-1jp7)).

1. **Prepare HyperOS:**
   - Enable Developer Options -> enable **USB debugging** AND **USB debugging (Security settings)** (requires SIM + Mi Account toggle on HyperOS).
   - Delete any Dual Apps / cloned profiles (`User 999`) and secondary users.
   - Temporarily remove all Google and Mi Accounts under **Settings -> Accounts** ([Stack Overflow](https://stackoverflow.com/questions/44155652/not-allowed-to-set-the-device-owner-because-there-are-already-several-users-on-t)).
   - Verify zero accounts remain from MacBook:
     ```bash
     adb shell dumpsys account list
     # Confirm: Accounts: 0
     ```
     ([OwnDroid Issues #233](https://github.com/BinTianqi/OwnDroid/issues/233))
2. **Install and promote the DPC APK:**
   - Install [OwnDroid](https://github.com/BinTianqi/OwnDroid) (or a minimal headless custom Kotlin DPC with no on-phone disable UI) via `adb install`:
     ```bash
     adb install owndroid.apk
     adb shell dpm set-device-owner com.bintianqi.owndroid/.Receiver
     ```
   - *(Fallback if live ADB enrollment is blocked on a specific HyperOS build:)* Factory reset and use Android's 6-tap welcome-screen QR code enterprise provisioning ([DEV Community](https://dev.to/lag_lagendary/bypass-xiaomi-hyperos-restrictions-how-to-make-dhizuku-a-device-owner-via-qr-code-1jp7)).
3. **Restore accounts & prevent HyperOS background killing:**
   - Sign back into your Google and Mi Accounts.
   - Set both the DPC APK and the local filter VPN app to **Battery Saver -> No restrictions** and enable **Autostart** in HyperOS Settings.

### 2.2 Three-Tier Enforcement Matrix

Global Private DNS blocks domains for *every* app (which would break `SignalBrowser`). Therefore, **total bans** use global Private DNS while **filtered platforms** (`x.com`, `youtube.com`) are blocked inside the per-app Always-On Lockdown VPN with a single-package exemption.

| Target Category | Enforcement Mechanism | Effect on Chrome & Other Apps | Effect on `SignalBrowser` APK |
| :--- | :--- | :--- | :--- |
| **Total Bans** (Instagram, TikTok, etc.) | `DevicePolicyManager.setGlobalPrivateDnsModeSpecifiedHost()` (NextDNS / Control D) + `UserManager.DISALLOW_CONFIG_PRIVATE_DNS` ([Android Developers](https://developer.android.com/work/versions/android-10)) | Completely unreachable in all apps and browsers | Blocked at DNS level + rejected by WebView domain fence |
| **Filtered Platforms** (X, YouTube) | `DevicePolicyManager.setAlwaysOnVpnPackage()` in lockdown mode with `lockdownWhitelist` ([Android Developers](https://developer.android.com/sdk/api_diff/29/changes/android.app.admin.DevicePolicyManager); [Android Enterprise](https://developer.android.com/work/dpc/network-telephony)) + `DISALLOW_CONFIG_VPN` | `x.com`, `twitter.com`, `youtube.com`, `youtu.be`, `googlevideo.com` dropped in all other apps/browsers | `com.focus.signalbrowser` is the **sole exempted package** and reaches X & YouTube directly |
| **Official Apps, APKs & Browsers** | `UserManager.DISALLOW_INSTALL_UNKNOWN_SOURCES_GLOBALLY` ([Android Developers](https://developer.android.com/sdk/api_diff/29/changes/android.os.UserManager)); hide/suspend official packages; Chrome managed config `URLBlocklist` ([Chrome Enterprise](https://chromeenterprise.google/policies/url-blocklist/)) + `DnsOverHttpsMode: off` ([Nomid MDM](https://www.nomidmdm.com/en/apps/com.android.chrome)); disable Mi Browser via ADB ([DEV Community](https://dev.to/digital-abetka/debloating-miui-hyperos-without-root-a-practical-adb-guide-2o2b)) | No APK sideloading (ReVanced/modded clients blocked), no Chrome DoH bypass ([NextDNS Help](https://help.nextdns.io/t/60hl37w/chrome-secure-dns-easily-bypass-nextdns)), no unmanaged browsers | Official X/YouTube apps remain hidden; `SignalBrowser` is the only entry point |

**Baseline ADB package disables (runnable via DPC or ADB):**
```bash
adb shell pm disable-user --user 0 com.mi.globalbrowser
adb shell pm disable-user --user 0 com.android.browser
# Official distracting apps (prefer DPC setApplicationHidden / setPackagesSuspended)
# com.twitter.android, com.instagram.android, com.zhiliaoapp.musically, com.google.android.youtube
```

---

## 3. Phase 2: Custom Filtered WebView APK (`SignalBrowser`)

- **Package ID:** `com.focus.signalbrowser`
- **Tech stack:** Minimal Kotlin Android app (~300–450 LOC), Android `WebView`, Room/SQLite, OkHttp, Kotlin Coroutines.
- **UI constraints (anti-impulse design):**
  - Bottom tab bar with strictly two tabs: **X** (`https://x.com/home`) and **YouTube** (`https://m.youtube.com/`).
  - **No** editable URL bar, **no** settings screen, **no** "pause/disable filter" button.

### 3.1 Strict Domain Fence (`WebViewClient.shouldOverrideUrlLoading`)

Allow navigation **only** to:
- `x.com`, `mobile.x.com`, `twitter.com` (for auth redirects)
- `m.youtube.com`, `youtube.com`, `youtu.be`
- Auth/OAuth hosts required for login (`accounts.google.com`, `appleid.apple.com`, etc.)

Block all other hosts or hand them off to managed Chrome (which enforces `URLBlocklist` and locked DNS/VPN).

### 3.2 Distraction-Stripping Injected CSS

Inject immediately on `onPageStarted` / `onPageFinished`:
- **On X (`x.com`):** Hide Explore tab (`a[href="/explore"]`), Trending/What's Happening sidebar, Grok tab, "Who to follow" modules, and promoted/ad cards.
- **On YouTube (`m.youtube.com`):** Hide Shorts shelves (`ytm-reel-shelf-renderer`), Shorts bottom nav tab, comment sections (`ytm-comment-section-header-renderer`), and related/up-next autoplay recommendations below videos.

### 3.3 Blur-Until-Cleared JS Observer + Kotlin Bridge

Every newly rendered tweet or YouTube video card starts blurred until Kotlin returns a cached or live Jev verdict:

```javascript
// Injected into both X (x.com) and YouTube (m.youtube.com) WebView tabs
(function () {
  const isYT = location.hostname.includes('youtube.com');
  const CARD_SEL = isYT
    ? 'ytm-rich-item-renderer, ytm-video-with-context-renderer'
    : 'article[data-testid="tweet"]';
  const LINK_SEL = isYT ? 'a[href*="/watch?v="]' : 'a[href*="/status/"]';
  const seen = new Set();

  window.__applyVerdicts = function (verdicts) {
    // verdicts: [{ id: string, allow: boolean }]
    verdicts.forEach(({ id, allow }) => {
      const el = document.querySelector(`[data-sb-id="${CSS.escape(id)}"]`);
      if (!el) return;
      if (allow) {
        el.style.filter = 'none';
        el.style.opacity = '1';
      } else {
        el.style.display = 'none';
      }
    });
  };

  const observer = new MutationObserver(() => {
    const batch = [];
    document.querySelectorAll(CARD_SEL).forEach((el) => {
      const id = el.querySelector(LINK_SEL)?.getAttribute('href');
      if (!id || seen.has(id)) return;
      seen.add(id);
      el.dataset.sbId = id;
      el.style.filter = 'blur(8px)';
      el.style.opacity = '0.15';
      el.style.transition = 'opacity 120ms ease';
      batch.push({
        id,
        platform: isYT ? 'yt' : 'x',
        text: el.innerText.slice(0, 600),
      });
    });
    if (batch.length && window.SignalBridge) {
      window.SignalBridge.classifyBatch(JSON.stringify(batch));
    }
  });

  observer.observe(document.body, { childList: true, subtree: true });
})();
```

---

## 4. Phase 3: Live Jev System-1 Screening & Local SQLite Cache

### 4.1 Why Jev System-1 Fits Live WebView Filtering

[Jev](https://en.wikipedia.org/wiki/Jev_(AI_model)) (TypeSafe AI's discriminative System-1 model, released September 2026) bypasses token-by-token text generation and evaluates multiple typed questions in parallel per request in **70–500 ms** at **$0.042 per million input tokens with free output** ([LangChain](https://www.langchain.com/blog/building-a-harness-with-jev); [NeuralTrust](https://neuraltrust.ai/blog/jev-typesafe-ai-security)).

**Estimated Monthly Cost Comparison (5,000 X posts/month, ~250 input tokens each = ~1.25M tokens):**
- **Official X API v2:** **$25.00/mo** at $0.005/post read ([Outstand](https://www.outstand.so/blog/x-api-pricing))
- **Third-Party X API (e.g., TwitterAPI.io):** **$0.75/mo** at $0.15/1,000 reads ([TwitterAPI.io](https://twitterapi.io/blog/twitter-api-pricing-2025))
- **WebView APK + Jev:** **~$0.05/mo** at $0.042/M input tokens, free output, $0 hosting ([NeuralTrust](https://neuraltrust.ai/blog/jev-typesafe-ai-security))

### 4.2 On-Device SQLite Verdict Cache

Before making any network call, `SignalBridge.classifyBatch()` queries a local SQLite/Room table:
```sql
CREATE TABLE verdict_cache (
  item_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  allow INTEGER NOT NULL,
  topic TEXT,
  relevance_prob REAL,
  created_at INTEGER NOT NULL
);
```
- Cache hits resolve in **< 2 ms** (scrolling back up or reopening the app never re-pays or re-blurs).
- Prune rows older than 30 days on app launch.

### 4.3 Jev Parallel Request Schema & Decision Thresholds

For cache misses, Kotlin dispatches concurrent requests to Jev ([LangChain](https://www.langchain.com/blog/building-a-harness-with-jev)):

```json
{
  "model": "jev-latest",
  "state": "Platform: X | Author: @karpathy | Text: New deep-dive on LLM tokenization edge cases...",
  "questions": {
    "is_relevant": {
      "type": "noul",
      "instructions": "Substantive AI, science, research, or software engineering content"
    },
    "is_noise": {
      "type": "noul",
      "instructions": "Drama, politics, ragebait, memes, or shallow engagement farming"
    },
    "topic": {
      "type": "choice",
      "options": ["AI", "Science", "Research", "Tech", "Other"]
    },
    "signal": {
      "type": "score",
      "levels": ["low", "medium", "high"]
    }
  }
}
```

**Routing rules:**
- **Auto-hide:** `is_relevant < 0.65` OR `is_noise > 0.45`.
- **Auto-reveal:** `is_relevant >= 0.80` AND `signal` in `["medium", "high"]`.
- **Optional System-2 escalation:** If `0.65 <= is_relevant < 0.80` (borderline confidence), optionally escalate only that item to a fast generative LLM ([Coursera](https://www.coursera.org/articles/jev-use-cases)); otherwise default to hide to favor signal over noise.

### 4.4 Pluggable `ClassifierClient` Interface

Because Jev is in limited early access ([Wikipedia](https://en.wikipedia.org/wiki/Jev_(AI_model))) and trails frontier LLMs on nuanced edge cases (72.5% vs. 84% in one third-party 200-item benchmark, per [NeuralTrust](https://neuraltrust.ai/blog/jev-typesafe-ai-security)), abstract screening behind a Kotlin interface:

```kotlin
interface ClassifierClient {
    suspend fun classify(item: FeedItem, rubric: CriteriaConfig): Verdict
}
// Implementations: JevClassifierClient (default) | GeminiFlashClassifierClient (fallback)
```

---

## 5. Phase 4: MacBook Control CLI (`blocklist.yaml` & `criteria.yaml`)

Keep all configuration exclusively on your MacBook so changes require deliberate laptop access.

**`blocklist.yaml`:**
```yaml
banned_packages:
  - com.twitter.android
  - com.instagram.android
  - com.zhiliaoapp.musically
  - com.google.android.youtube
  - com.mi.globalbrowser
  - com.android.browser

global_dns_blocks: # Pushed to NextDNS / Control D API
  - instagram.com
  - tiktok.com

vpn_per_app_blocks: # Enforced by Always-On Lockdown VPN for all apps except exempted_packages
  - x.com
  - twitter.com
  - youtube.com
  - youtu.be
  - googlevideo.com

exempted_packages:
  - com.focus.signalbrowser
```

**`criteria.yaml`:**
```yaml
provider: jev # or gemini-flash
thresholds:
  min_relevance: 0.80
  borderline_floor: 0.65
  max_noise: 0.45
  escalate_borderline: false
topics: ["AI", "Science", "Research", "Tech", "Other"]
include_instructions: "Substantive AI, science, research, or software engineering content"
exclude_instructions: "Drama, politics, ragebait, memes, or shallow engagement farming"
```

**`android/sync.py` (invoked via `python3 focus.py android ...`) responsibilities:**
1. Sync `global_dns_blocks` to your DNS provider API (NextDNS/Control D).
2. Sync `banned_packages`, Chrome `URLBlocklist` + `DnsOverHttpsMode: off`, and `vpn_per_app_blocks` + `exempted_packages` to your Xiaomi phone via ADB / DPC intents.
3. Convert `config/criteria.yaml` -> `android/signal-browser/app/src/main/assets/criteria.json`, run `./gradlew assembleRelease`, and push `adb install -r app-release.apk` in under 15 seconds.

---

## 6. Phase 5: Execution Order, Verification Gates & Safe Rollback

Build and verify `SignalBrowser` **before** enrolling Device Owner so your filtered feed is proven working before native apps and browsers are sealed.

| Stage | Deliverable | Verification Gate Before Moving On | Est. Effort |
| :--- | :--- | :--- | :--- |
| **1. Build `SignalBrowser` APK** | Kotlin WebView app (X + YouTube tabs), domain fence, JS/CSS hooks, SQLite cache, `ClassifierClient` | Sign into X & YouTube inside APK; confirm off-topic tweets/videos hide in <500 ms and Shorts/Explore stay hidden | 1–2 evenings |
| **2. HyperOS Lockdown** | Device Owner enrollment (OwnDroid or headless DPC) + Global Private DNS + Per-App Lockdown VPN + Chrome policy | Confirm Play Store apps, sideloaded APKs, and Chrome `x.com`/`youtube.com` fail while `SignalBrowser` loads cleanly | 1–2 hours |
| **3. MacBook Control CLI** | `blocklist.yaml`, `criteria.yaml`, and `sync.py` | Add a test domain and topic rule on MacBook; verify both sync to phone in one command | 1 hour |

### Safe Rollback & Trial-Week Protocol

- **Keep USB debugging authorized on your MacBook for Week 1:** Verify you can cleanly deactivate Device Owner (via OwnDroid's deactivate button or a debug build's `adb shell dpm remove-active-admin`) without needing a factory reset.
- **Validate essential apps first:** Confirm banking apps, messaging, and work apps function cleanly under the per-app lockdown VPN and global Private DNS before disabling USB debugging or removing on-phone admin UI.

---

## 7. References

1. [Bypass Xiaomi HyperOS Restrictions: How to Make Dhizuku a Device Owner via QR Code — DEV Community (Oct 2026)](https://dev.to/lag_lagendary/bypass-xiaomi-hyperos-restrictions-how-to-make-dhizuku-a-device-owner-via-qr-code-1jp7)
2. [Debloating MIUI / HyperOS Without Root: A Practical ADB Guide — DEV Community (Jun 2026)](https://dev.to/digital-abetka/debloating-miui-hyperos-without-root-a-practical-adb-guide-2o2b)
3. [OwnDroid: Use Android Device Owner Privilege to Manage Your Device — GitHub](https://github.com/BinTianqi/OwnDroid)
4. [OwnDroid Issue #233: Checking Device Accounts via `dumpsys` — GitHub (Jan 2026)](https://github.com/BinTianqi/OwnDroid/issues/233)
5. [Setting Device Owner Without Factory Reset by Removing Accounts — Stack Overflow](https://stackoverflow.com/questions/44155652/not-allowed-to-set-the-device-owner-because-there-are-already-several-users-on-t)
6. [android.os.UserManager: `DISALLOW_INSTALL_UNKNOWN_SOURCES_GLOBALLY` — Android Developers](https://developer.android.com/sdk/api_diff/29/changes/android.os.UserManager)
7. [android.app.admin.DevicePolicyManager: `setAlwaysOnVpnPackage` Lockdown Allowlist — Android Developers](https://developer.android.com/sdk/api_diff/29/changes/android.app.admin.DevicePolicyManager)
8. [What's New for Enterprise in Android 10: Global Private DNS — Android Developers](https://developer.android.com/work/versions/android-10)
9. [Networking and Telephony: Always-On VPN Lockdown Mode — Android Enterprise](https://developer.android.com/work/dpc/network-telephony)
10. [URLBlocklist Policy for Chrome on Android — Chrome Enterprise](https://chromeenterprise.google/policies/url-blocklist/)
11. [Google Chrome Managed Configuration for Android (`DnsOverHttpsMode`) — Nomid MDM (Nov 2026)](https://www.nomidmdm.com/en/apps/com.android.chrome)
12. [Chrome Secure DNS (DoH) Bypassing System Private DNS — NextDNS Help Center](https://help.nextdns.io/t/60hl37w/chrome-secure-dns-easily-bypass-nextdns)
13. [X API Pricing 2026: Pay-Per-Use Rates ($0.005/Read) — Outstand (Sep 2026)](https://www.outstand.so/blog/x-api-pricing)
14. [X API vs. Third-Party Per-Result Pricing ($0.15/1,000 Tweets) — TwitterAPI.io](https://twitterapi.io/blog/twitter-api-pricing-2025)
15. [YouTube Data API v3 Limitations on Home & Subscriptions Feeds — Stack Overflow (Nov 2026)](https://stackoverflow.com/questions/80015526/youtube-data-api-v3-how-to-list-my-subscriptions-feed-while-excluding-videos-i)
16. [Jev (AI model) — Wikipedia](https://en.wikipedia.org/wiki/Jev_(AI_model))
17. [What Is Jev? A Guide to TypeSafe AI's System One Model — LangChain (Sep 2026)](https://www.langchain.com/blog/building-a-harness-with-jev)
18. [Jev TypeSafe AI: Pricing, Latency, and Benchmarks — NeuralTrust (Oct 2026)](https://neuraltrust.ai/blog/jev-typesafe-ai-security)
19. [Jev Use Cases: Hybrid System-1 and LLM Workflows — Coursera (Nov 2026)](https://www.coursera.org/articles/jev-use-cases)
