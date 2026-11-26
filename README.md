# Focus App — Cross-Device Lockdown & Curated Feed (`SignalBrowser`)

Zero-server ($0/mo hosting) system that blocks distracting social media, apps, and browsers across both **Xiaomi HyperOS (Android)** and **macOS**, while preserving selective, AI-screened access to your real logged-in **X ("For You")** and **YouTube** feeds inside a dedicated, distraction-stripped `SignalBrowser` app.

- **Android (Xiaomi HyperOS):** Kotlin WebView APK (`com.focus.signalbrowser`) + **OwnDroid** (Device Owner DPC) + **RethinkDNS** (Always-On Per-App Lockdown VPN) + **NextDNS** (OTA Global Private DNS). See [docs/hyperos_curated_feed_plan.md](docs/hyperos_curated_feed_plan.md).
- **macOS:** Native Swift/AppKit `WKWebView` app (`SignalBrowser.app`) + **`signal-daemon`** (local DNS blocker + authenticated HTTP `CONNECT` proxy) + `.mobileconfig` browser policies + kernel `pf` rules + `focusadmin` account separation. See [docs/macos_curated_feed_plan.md](docs/macos_curated_feed_plan.md).

Both platforms share **one single source of truth** at the repo root (`blocklist.yaml`, `criteria.yaml`, `.env`).

---

## Repository Layout

```text
focus-app/
├── .env                         # Shared API keys (gitignored)
├── blocklist.yaml               # Shared blocked sites, per-app VPN domains & Android packages
├── criteria.yaml                # Shared AI screening models, topics & thresholds
├── sync.py                      # Android build, ADB install, NextDNS & OwnDroid CLI
├── signal-browser/              # Android Kotlin WebView APK (com.focus.signalbrowser)
├── vendor/                      # Gitignored downloaded APKs (OwnDroid, RethinkDNS) & exported policies
├── macos/
│   ├── sync_mac.py              # macOS build, verifier & lockdown generator CLI
│   ├── SignalDaemon/            # Swift local DNS filter (127.0.0.1:53) + CONNECT proxy (127.0.0.1:41937)
│   ├── SignalBrowserMac/        # Native macOS WKWebView app (X + Desktop YouTube)
│   └── dist/                    # Gitignored macOS build & lockdown artifacts
└── docs/
    ├── hyperos_curated_feed_plan.md
    └── macos_curated_feed_plan.md
```

---

## Shared Configuration

### 1. `.env` (API Keys — Gitignored)

```env
# Required (at least one classifier key)
TYPESAFE_API_KEY=...        # Primary System-1 classifier (Jev: https://api.typesafe.ai/v1/systemone)
OPENROUTER_API_KEY=...      # Fallback / System-2 escalator (e.g. google/gemini-3.8-flash)
GOOGLE_API_KEY=...          # Secondary direct Gemini Flash fallback

# Optional — Android OTA DNS & OwnDroid ADB automation
NEXTDNS_API_KEY=...         # Enables `python3 sync.py sync-dns` (OTA total-ban sync)
NEXTDNS_PROFILE_ID=...      # NextDNS 6-char profile ID
OWNDROID_API_KEY=...        # Enables `python3 sync.py sync-packages` via OwnDroid ApiReceiver
```

API keys are injected at compile time (Android `BuildConfig` / macOS `GeneratedSecrets.swift`) and are never committed to git.

### 2. `blocklist.yaml` (Shared Domains & Android Apps)

```yaml
banned_packages:                # Android apps hidden via OwnDroid
  - com.twitter.android
  - com.instagram.android
  - com.zhiliaoapp.musically
  - com.google.android.youtube
  - app.revanced.android.youtube
  - com.revanced.net.revancedmanager
  - com.mi.globalbrowser
  - com.android.browser

global_dns_blocks:              # Total ban everywhere (Android NextDNS/RethinkDNS/Chrome + macOS DNS/hosts/.mobileconfig)
  - instagram.com
  - tiktok.com
  - reddit.com
  - redd.it
  - streamzy.org                # + 40+ pirated movie streaming variants/mirrors (see blocklist.yaml)

vpn_per_app_blocks:             # Blocked in all browsers/apps EXCEPT SignalBrowser
  - x.com
  - twitter.com
  - youtube.com
  - youtu.be
  - googlevideo.com

exempted_packages:              # Sole Android package allowed to bypass Always-On Lockdown VPN
  - com.focus.signalbrowser
```

### 3. `criteria.yaml` (Shared AI Screening Rubric)

```yaml
provider: jev                          # jev | openrouter | gemini
fallback_provider: openrouter
jev_model: jev-latest
openrouter_model: google/gemini-3.8-flash
gemini_model: gemini-3.8-flash
show_topic_badge: false                # Set true to show "SIGNAL · <Topic>" pills on cards

thresholds:
  min_relevance: 0.20                  # Allow if relevance >= min_relevance (and noise <= max_noise)
  borderline_floor: 0.10               # Floor for topic-matched posts
  max_noise: 0.55                      # Always hide if noise > max_noise
  min_signal_score: 0.40               # Allow high-signal items (0.0–2.0 scale) even if topic=Other
  allow_matching_topic: true           # Allow items matching any non-Other topic below max_noise
  escalate_borderline: false           # Escalate borderline items to fallback LLM if true

topics:
  AI: Artificial intelligence, LLMs, machine learning, agents, neural networks, AI tools or demos
  Science: Physics, biology, chemistry, mathematics, neuroscience, scientific discoveries
  Research: Academic papers, preprints, benchmarks, experiments, technical explainers
  Tech: Software engineering, coding, systems, startups, developer tools, hardware, tech news
  Other: Everything else outside AI, science, research, and technology

signal_criteria:
  - Low signal, superficial filler, clickbait, meme, or spam
  - Medium signal, interesting update, useful link, commentary, or practical demo
  - High signal, deep technical insight, original research, or thorough engineering breakdown

include_instructions: AI, machine learning, science, research, software engineering, developer tools, tech news, or educational content
exclude_instructions: Drama, politics, ragebait, celebrity gossip, mindless memes, clickbait, or shallow engagement farming
```

---

## Common Management Workflows

### Add or remove a blocked website (e.g., `reddit.com`)

1. Add `reddit.com` under `global_dns_blocks:` in `blocklist.yaml`.
2. **Push to Android (over the air, no USB needed with NextDNS):**
   ```bash
   python3 sync.py sync-dns
   # Optional: also refresh Chrome URLBlocklist / RethinkDNS reference JSON
   python3 sync.py export-policies
   ```
3. **Push to macOS (from `focusadmin` once locked down):**
   ```bash
   python3 macos/sync_mac.py build
   python3 macos/sync_mac.py generate-lockdown
   sudo bash macos/dist/lockdown/install_lockdown.sh
   ```
   *(Updates `SignalBrowser.app`'s bundled `blocklist.json`, `signal-daemon`'s DNS/proxy lists, `/etc/hosts`, and opens the refreshed `focus-browsers.mobileconfig` for one-click approval in System Settings → General → Device Management.)*

### Tune AI filtering strictness, topics, or models

1. Edit `criteria.yaml`:
   - **Too strict (hiding posts you want)?** Raise `max_noise` slightly (e.g. `0.55 → 0.65`) or lower `min_relevance` / broaden `topics` & `include_instructions`.
   - **Too loose (letting fluff through)?** Lower `max_noise` (e.g. `0.55 → 0.40`), raise `min_relevance` (e.g. `0.20 → 0.40`), or set `allow_matching_topic: false`.
   - **Test live against Jev before deploying:**
     ```bash
     python3 sync.py test-classifier
     ```
2. **Push to Android (~2 seconds; preserves X & YouTube logins and auto-flushes old cached verdicts):**
   ```bash
   python3 sync.py install --launch
   ```
3. **Push to macOS (preserves X & YouTube logins and auto-flushes old cached verdicts on relaunch):**
   ```bash
   python3 macos/sync_mac.py build
   # If lockdown is active (from focusadmin):
   sudo bash macos/dist/lockdown/install_lockdown.sh
   ```
   Quit and reopen `SignalBrowser.app` to apply the updated `criteria.json`.

### Hide or unhide an Android app

1. Add the package ID under `banned_packages:` in `blocklist.yaml`.
2. Push via OwnDroid `ApiReceiver` over ADB:
   ```bash
   python3 sync.py sync-packages
   # To temporarily restore a hidden app:
   python3 sync.py sync-packages --unhide com.example.app
   ```

### Sync everything to Android in one command

```bash
python3 sync.py sync-all --launch
```

---

## Android (`SignalBrowser` + Xiaomi HyperOS Lockdown)

### `SignalBrowser` Features
- Ultra-slim `26dp` top tab bar with **X**, live counter (`X ✓ · Y ✕ · Z…`), and **YouTube** (long-press a tab to reload; no URL bar, settings, or disable switch).
- Automatically hides ads (`Ad from ...`, `Promoted`, `Sponsored`, YouTube ad slots), X Explore/Grok/Trending, and YouTube Shorts/comments/up-next recommendations without spending API calls.
- Local SQLite verdict cache (`<2 ms` hits, 30-day pruning, auto-clears when `criteria.yaml` changes).
- Strict `DomainFence` keeps Google/X OAuth inside the app, blocks `/explore`, `/i/grok`, `/shorts`, and `intent://` escapes, and hands off external links (e.g. arXiv/GitHub) to managed Chrome.

### Android CLI Reference (`sync.py`)

| Command | Purpose |
| :--- | :--- |
| `python3 sync.py build [--release]` | Convert `criteria.yaml` → `criteria.json` and compile APK |
| `python3 sync.py install [--launch]` | Build APK and install via `adb install -r` |
| `python3 sync.py test-classifier` | Run live Jev test against `criteria.yaml` |
| `python3 sync.py check-device` | Inspect connected phone model, users, account count, and installed banned apps |
| `python3 sync.py pair <pair_ip:port> <code> [connect_ip:port]` | Pair & connect Wireless ADB |
| `python3 sync.py enroll-dpc` | Verify `Accounts: 0` and enroll OwnDroid as Device Owner |
| `python3 sync.py sync-dns` | Push `global_dns_blocks` to NextDNS API |
| `python3 sync.py sync-packages [--unhide PKG]` | Hide/unhide `banned_packages` via OwnDroid `ApiReceiver` |
| `python3 sync.py export-policies` | Export Chrome `URLBlocklist`, RethinkDNS domains, and Always-On VPN settings to `vendor/android_policies.json` |
| `python3 sync.py disable-browsers` | Disable Mi Browser / AOSP Browser via `pm disable-user` |
| `python3 sync.py sync-all [--launch]` | Run `install` + `sync-dns` + `sync-packages` + `export-policies` |

### HyperOS Device Owner Setup & Safe Rollback
1. **Enroll OwnDroid (`com.bintianqi.owndroid/.Receiver`):**
   - In *Developer options*, enable **USB debugging**, **Install via USB**, and **USB debugging (Security settings)** (`persist.security.adbinput=1`). *(HyperOS requires a Mi Account to flip "Security settings" ON; once ON, it stays ON after you sign out of Mi Account.)*
   - Remove Dual Apps (if any) and temporarily remove all accounts under *Settings → Accounts & sync* + *Mi Account*. *(Removing WhatsApp/Telegram sync entries only removes contacts sync, never chats. If WhatsApp keeps recreating its sync account in the background, briefly freeze it with `adb shell pm disable-user --user 0 com.whatsapp` right as `Accounts: 0` is reached, enroll, then immediately `adb shell pm enable com.whatsapp`.)*
   - Run:
     ```bash
     python3 sync.py enroll-dpc
     ```
   - Sign back into your Google & Mi Accounts right after it succeeds.
2. **Prevent HyperOS killing background apps:** Whitelist **OwnDroid** and **RethinkDNS** from Doze (`adb shell dumpsys deviceidle whitelist +com.bintianqi.owndroid +com.celzero.bravedns` and *Battery Saver → No restrictions* + *Autostart*).
3. **Configure Lockdown (run `python3 sync.py export-policies` for exact copy-paste values):**
   - **RethinkDNS (`com.celzero.bravedns`):**
     - Add exact + wildcard domain blocks (e.g. `x.com` & `*.x.com`, `youtube.com` & `*.youtube.com`, `reddit.com` & `*.reddit.com`, `streamzy.org` & `*.streamzy.org`) under **Configure → Firewall → IP & Port rules → Domain rules → Create (+)**.
     - Allow `SignalBrowser` to pass through untouched under **Configure → Apps → SignalBrowser → Bypass DNS & Firewall**.
     - Tap **START** on RethinkDNS Home and accept the VPN prompt.
   - **OwnDroid (`com.bintianqi.owndroid`):**
     - **Network → Always-on VPN:** Pick `com.celzero.bravedns`, toggle **Enable lockdown** ON, tap **Apply**.
     - **User restriction:** Enable **Network → `no_config_vpn`** and **Applications → `no_install_unknown_sources_globally`**.
     - **Applications → Filter (`Both`) → Chrome (`com.android.chrome`) → Managed configuration:** Set **`DnsOverHttpsMode = off`** and **`URLBlocklist`** to the JSON array from `vendor/android_policies.json`.
     - **Settings → API:** Toggle **Enable**, generate a key, save `OWNDROID_API_KEY=<key>` to `.env`, and run `python3 sync.py sync-packages` to hide `com.google.android.youtube` and any other `banned_packages`.
     - *(Optional OTA global DNS sync)* **Network → Private DNS:** Lock to your NextDNS hostname (`<profile>.dns.nextdns.io`), enable `no_config_private_dns`, add `NEXTDNS_API_KEY` + `NEXTDNS_PROFILE_ID` to `.env`, and run `python3 sync.py sync-dns`.
4. **Safe rollback (Week 1):** Keep USB debugging authorized on your MacBook and verify banking/messaging/work apps work before hardening OwnDroid access further. To cleanly remove Device Owner without factory resetting, use OwnDroid's **Deactivate** option.

---

## macOS (`SignalBrowser.app` + `SignalDaemon`)

### macOS CLI Reference (`macos/sync_mac.py`)

| Command | Purpose |
| :--- | :--- |
| `python3 macos/sync_mac.py build [--rotate-token]` | Compile `signal-daemon` and `SignalBrowser.app` from shared `blocklist.yaml` + `criteria.yaml` + `.env` |
| `python3 macos/sync_mac.py test-stage1` | Verify live classifier, proxy auth/PID/allowlist gates, DoH tunnel, and DNS blocker |
| `python3 macos/sync_mac.py run-dev` | Run `signal-daemon --proxy-only` + `SignalBrowser.app` for non-root Stage 1 testing |
| `python3 macos/sync_mac.py generate-lockdown` | Generate `.mobileconfig`, `pf` anchor, LaunchDaemons, and install/rollback scripts in `macos/dist/lockdown/` |

### macOS Lockdown & Safe Rollback
1. **Stage 1 (no root required):**
   ```bash
   python3 macos/sync_mac.py build
   python3 macos/sync_mac.py test-stage1
   python3 macos/sync_mac.py run-dev
   ```
2. **Stage 2 (install lockdown while still Admin):**
   ```bash
   python3 macos/sync_mac.py generate-lockdown
   sudo bash macos/dist/lockdown/install_lockdown.sh
   ```
   Approve the opened **Focus Lockdown** profile in *System Settings → General → Device Management*.
3. **Stage 3 (account separation):** Follow `bash macos/dist/lockdown/setup_accounts.sh` to create `focusadmin` and demote your daily user to Standard.
4. **Rollback:** From an Admin account (`focusadmin`), run:
   ```bash
   sudo bash macos/dist/lockdown/rollback_lockdown.sh
   ```
   Then remove **Focus Lockdown** in *System Settings → General → Device Management*.
