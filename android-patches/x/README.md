# X Signal Filter — Patched Native Android APK (Morphe + Piko + AI Filter)

Self-contained MacBook build pipeline that patches the **official native X Android app** (`com.twitter.android`, NewX `12.46.1-prod.01`) with Crimera's Piko patches plus our custom Home-feed-only AI content filter and video auto-scroll lock—with zero Device Owner / VPN / DNS lockdown required.

Reads `../../.env` and `../../config/criteria.yaml` read-only and never modifies any files outside `android-patches/x/`.

---

## What It Patches

1. **Stage 1 — Crimera Piko (`v3.12.0-dev.6`) via Morphe CLI (`v2.4.0`):**
   - `NewX: Remove ads` (default ON)
   - `NewX: Filter posts by keyword` (also wires NewX's post text / author / ID model adapters)
   - `NewX: Hide who to follow` (promoted to default ON in Stage 2)
   - `NewX: Hide Discover more` (promoted to default ON in Stage 2)
   - `NewX: Hide premium upsell` (toggleable in Piko Settings)
   - `NewX: Disable video player scrolling` (promoted to default ON in Stage 2)
2. **Stage 2 — Custom DEX Patch (`SignalApkPatcher` + `SignalAiFilter`):**
   - **Home-Feed-Only AI Filter:** Hooks `NewXTimelineSuccess.<init>(timelineType, timelineItems, ...)` to run Piko's ad/clutter filter everywhere, then applies AI screening **only** when `timelineType` is `FOR_YOU`, `FOLLOWING`, `RANKED_FOLLOWING`, or `HOME_SUBSCRIBED`—leaving profiles, search results, threads, bookmarks, and lists unfiltered.
   - **Remove "Videos for you" / Video Carousels (Home Feed):** Strips horizontal/grid video recommendation modules (`MediaShort` modules, `CompactCarousel`, `VerticalGrid`, and `"Videos for you"` header/metadata modules) on Home timelines before AI classification and before Compose renders them—leaving profile media grids and normal conversation threads untouched.
   - **Zero Flash / Zero Layout Shift:** Rejected posts and video carousels are dropped from NewX's immutable timeline list *before* Compose renders them.
   - **Resilient Classifier + Two-Tier Cache:** Runs 6-thread parallel **Jev (Typesafe System-1) → OpenRouter → Gemini Flash** calls backed by an L1 in-memory `ConcurrentHashMap` + L2 SQLite cache (`x_signal_verdicts.db`, 30-day TTL, auto-clears whenever `../config/criteria.yaml` changes).
   - **Video Auto-Scroll & Swipe Lock (1 video still playable):** Forces `PersistentVideoSettings.isAutoAdvanceEnabled = false` so finishing a video never auto-advances to the next one, and flips Piko's `disable_video_scrolling` default to ON so vertical reel swiping is blocked while full playback controls remain active.

---

## Project Layout

```text
android-patches/x/
├── README.md
├── .gitignore                   # Ignores vendor/, work/, dist/, keystores, APKs, secrets
├── build.py                     # MacBook build + sign + optional ADB install CLI
├── patcher/
│   └── SignalApkPatcher.java    # dexlib2 post-Piko bytecode injector & APK repacker
└── runtime/
    ├── stub/                    # Compile-only stubs for Piko's NewXTimelineFilter & Utils
    └── src/com/focus/xsignal/
        ├── SignalAiFilter.java        # Home-feed gate, parallel batching, module cleanup
        ├── SignalClassifierClient.java # Pure HttpsURLConnection Jev/OpenRouter/Gemini client
        └── SignalVerdictCache.java     # L1 memory + L2 SQLite verdict cache
```

Generated at build time (all gitignored):
- `vendor/` — Downloaded `morphe-cli.jar` and `piko-dev.mpp`
- `work/piko-base.apk` — Cached Stage 1 Piko-patched APK (reused across rubric edits)
- `work/gen/.../SignalConfig.java` — Generated API keys + rubric constants (never tracked in git)
- `work/x-signal-local.keystore` — Persistent local signing key so updates install over existing logins
- `dist/x-signal-filtered.apk` — Final zipaligned, v3-signed `arm64-v8a` APK

---

## Prerequisites (MacBook)

- **Java 21** (`java`, `javac`, `keytool`)
- **Python 3** with `PyYAML`
- **Android SDK** (`build-tools` with `d8`, `zipalign`, `apksigner`, plus `platforms/android-35/android.jar` and `adb`)
- Clean official X `.apkm` from APKMirror in `~/Downloads/` (tested on `com.twitter.android_12.46.1-prod.01-*.apkm`), or passed via `--apkm <path>`

---

## Build & Install

```bash
# Build signed APK at android-patches/x/dist/x-signal-filtered.apk
python3 android-patches/x/build.py

# Build and install directly over USB / Wireless ADB (preserves login on updates)
python3 android-patches/x/build.py --install

# Use a specific base .apkm or force re-running Stage 1 Piko patches
python3 android-patches/x/build.py --apkm ~/Downloads/com.twitter.android_12.46.1-prod.01.apkm --rebuild-piko
```

### First-Time Install Notes
- **Uninstall the Play Store X app first** (Android blocks installing a differently-signed `com.twitter.android` over Play Store's signature).
- **Disable Play Store auto-update** for X so Play Store doesn't overwrite your patched build.
- **Sign in with username/email + password (+ 2FA)** (*"Continue with Google"* typically fails on re-signed APKs).
- **In-app Piko Settings:** Open **X → Settings → Piko Settings** anytime to review or toggle Piko's ad block, Who to Follow, Discover More, Premium upsell, keyword filter, or video scroll lock.

---

## Fast Rubric Updates (~4–10 seconds)

Because Stage 1 (`work/piko-base.apk`) is cached and signing reuses `work/x-signal-local.keystore`, editing `../../config/criteria.yaml` and running:

```bash
python3 android-patches/x/build.py --install
```

recompiles only the ~26 KB `SignalAiFilter` DEX, re-injects, signs, and updates the app in-place via `adb install -r`—preserving your X login and automatically flushing cached verdicts for the new rubric hash.

---

## Live Verification (`adb logcat`)

```bash
adb logcat -s XSignalFilter
```

Example live output:
```text
I XSignalFilter: Loaded 546 cached verdicts into L1 memory
I XSignalFilter: type=FOR_YOU main=true total=84 newApi=0 kept=36 hidden=48
```
