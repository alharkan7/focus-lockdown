# LinkedIn Signal Filter — Patched Native Android App (SDUI DEX Patch + AI Filter)

Self-contained MacBook build pipeline that patches the **official native LinkedIn Android app** (`com.linkedin.android`, tested on `4.1.1280` `arm64-v8a` splits) with our Home-feed-only AI content filter and Promoted/Puzzles/Premium-upsell stripping—with zero Device Owner, VPN, or DNS lockdown required.

Reads `../../.env` and `../../config/criteria.yaml` read-only and never modifies any files outside `android-patches/linkedin/`.

---

## How It Works

LinkedIn Android renders its Home feed (`ForYouFeed` / `MainFeed`) through its Jetpack Compose **SDUI** engine (`SduiPagedList` + `SduiComponentViewData`).

1. **DEX Bytecode Hooks (`LinkedInApkPatcher`):**
   - Hooks `BaseApplication.attachBaseContext(Context)` → `SignalAiFilter.initContext(Context)` to initialize the SQLite verdict cache at app startup.
   - Hooks `SduiPagedList.addAll(Collection)` → `SignalAiFilter.filterCollection(this, items)` so every initial, cached, and paginated feed batch is screened before Compose renders it.
   - Relocates the 2 hooked classes out of `classes4.dex` (which is packed to the 65,535 DEX ref limit) into a newly appended `classes9.dex` alongside `com.focus.lisignal.*`.
2. **Runtime Filter (`SignalAiFilter`):**
   - **Home-Feed-Only Gating:** Reads `TransformContext.getScreenContext().getScreenId()` / `getPageKey()` and `paginationPageKey` so AI screening runs strictly on Home feed (`MainFeed` / `ForYouFeed` / `p_flagship3_feed`)—leaving Jobs, Messaging, Profiles, Search, My Network, and comment threads untouched (while still stripping Promoted cards on Notifications).
   - **Zero-Reflection SDUI Extraction:** Uses LinkedIn's native `SduiComponentViewData.accept(ComponentVisitor)` + `TextModel.getText()` (with a bounded reflection fallback) to collect author, commentary, attachments, URNs (`urn:li:activity:...`), and Promoted/Sponsored/Puzzle/Premium-upsell labels.
   - **Main-Thread Safe & Zero Flash:** Runs 6-thread parallel **Jev → OpenRouter → Gemini Flash** calls backed by an L1 `ConcurrentHashMap` + L2 SQLite cache (`li_signal_verdicts.db`, 30-day TTL, auto-clears whenever `../config/criteria.yaml` changes). Synchronous on background threads; offloads uncached items off-thread when called on the UI thread and re-inserts only allowed posts cleanly.

---

## Build & Install

```bash
# Pull stock splits from USB (cached in work/stock/), patch, zipalign & v3-sign all splits in dist/
python3 android-patches/linkedin/build.py

# Build and install over USB (preserves login on subsequent rubric updates)
python3 android-patches/linkedin/build.py --install

# First-time install only (replaces Play Store signature)
python3 android-patches/linkedin/build.py --install --replace-stock
```

### First-Time Install Notes
- **Uninstall the Play Store LinkedIn app first** (or pass `--replace-stock`) because Android blocks installing a locally-signed APK over Play Store's signature.
- **Tap "Install"** if Xiaomi HyperOS shows the on-screen *Install via USB* prompt.
- **Disable Play Store auto-update** for LinkedIn so Play Store doesn't overwrite your patched build.
- **Sign in with email + password (+ 2FA)** (*"Continue with Google"* typically fails on re-signed APKs).
- **Rollback to stock anytime:** `adb uninstall com.linkedin.android && adb install-multiple --no-incremental android-patches/linkedin/work/stock/*.apk`.

---

## Fast Rubric Updates (~5–10 seconds)

Because the 3 untouched split APKs (`arm64_v8a`, `en`, `xxhdpi`) stay cached and signing reuses `work/li-signal-local.keystore`, editing `../../config/criteria.yaml` and running:

```bash
python3 android-patches/linkedin/build.py --install
```

recompiles only `SignalAiFilter`, patches `base.apk`, and updates in-place—preserving your LinkedIn login and automatically clearing cached verdicts for the new rubric hash.

---

## Live Verification (`adb logcat`)

```bash
adb logcat -s LiSignalFilter
```
