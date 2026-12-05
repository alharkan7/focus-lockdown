# Implementation Plan: macOS Tamper-Resistant Lockdown & Filtered WebView App (`SignalBrowser.app`)

> **Purpose:** Engineering spec for the **macOS desktop counterpart** to [android.md](./android.md), stored under `macos/`. Verified against **macOS 26.3.1 (`arm64`, Swift 6.2.3 CommandLineTools)** — **$0 hosting**, **zero external DNS accounts (no NextDNS required)**, **no Xcode download**, and **no $99 Apple Developer Program membership**.

---

## 1. Architecture Summary & Design Decisions

This system mirrors the Xiaomi HyperOS lockdown on macOS: **total bans** (`instagram.com`, `tiktok.com`, etc.) are unreachable everywhere, **filtered platforms** (`x.com`, `youtube.com`, `youtu.be`, `googlevideo.com`) are blocked in every browser and CLI tool on the Mac, and your real logged-in **X "For You"** and **YouTube Home** feeds are accessible **only** through a native macOS `SignalBrowser.app` that shares root `blocklist.yaml`, `criteria.yaml`, and `.env` API keys (`TYPESAFE_API_KEY`, `OPENROUTER_API_KEY`, `GOOGLE_API_KEY`) with the Android app.

### Why This Architecture (Zero External Accounts, Zero Paid Developer Certs)

1. **No Apple Network Extension (`NEFilterDataProvider`):** Requires a $99/yr Apple Developer account, Apple-granted entitlements, and notarization. Instead, we combine a **local root daemon (`signal-daemon`)** + **managed browser policies (`.mobileconfig`)** + **kernel `pf` firewall rules** + **`WKWebsiteDataStore.proxyConfigurations`** (macOS 14+, built into the macOS 26 SDK).
2. **No NextDNS or cloud DNS account:** `signal-daemon` runs a tiny local DNS filter on `127.0.0.1:53` (paired with `/etc/hosts` and `pf`) that instantly returns `NXDOMAIN` for every exact and wildcard subdomain in `blocklist.yaml` + Private Relay/DoH canaries, while forwarding everything else upstream. **Google Docs, Drive, Sheets, Gmail, Search, and Gemini remain 100% unaffected** because blocking is by exact domain name, never shared Google IPs.
3. **Per-app exemption for `SignalBrowser.app` only:** `SignalBrowser.app` wires its `WKWebView` to `signal-daemon`'s authenticated HTTP `CONNECT` proxy on `127.0.0.1:41937` via `WKWebsiteDataStore.proxyConfigurations`. Because HTTP `CONNECT` passes target hostnames directly to the proxy, `signal-daemon` resolves allowlisted X/YouTube hosts directly via upstream DoH (`https://1.1.1.1/dns-query`), bypassing the local `127.0.0.1:53` `NXDOMAIN` block.
4. **Tamper-resistance via Account Separation:** A dedicated **`focusadmin`** Admin account owns `.mobileconfig` profiles, root LaunchDaemons, `pf` rules, `/etc/hosts`, `/usr/local/libexec/signal-daemon`, and `/Applications/SignalBrowser.app`. Your daily account (`alharkan`) is demoted to a **Standard (non-admin)** user — full developer tooling (`git`, `swift`, `python3`, `brew`, `Cursor`, `Ghostty`, `Gradle`, `adb`), zero ability to undo lockdown rules or edit `SignalBrowser.app`.

```text
[Control Plane — focusadmin only]
  config/blocklist.yaml + config/criteria.yaml + .env
        │
        ▼
  python3 focus.py macos ...  (macos/sync.py)
    ├──► focus-browsers.mobileconfig (Chrome/Firefox/Brave/Arc/Edge URLBlocklist + DoH off + no Private Relay)
    ├──► /etc/pf.anchors/com.focus.lockdown (blocks port 53/853 + public DoH IPs for daily user)
    ├──► /usr/local/libexec/signal-daemon (LaunchDaemon: 127.0.0.1:53 DNS blocker + 127.0.0.1:41937 CONNECT proxy)
    └──► /Applications/SignalBrowser.app (root:wheel WKWebView app with baked criteria.json + inject.js)

[Runtime Plane — Daily Standard User: alharkan]
  Chrome / Safari / curl / Any Browser ──► 127.0.0.1:53 DNS + .mobileconfig + pf ──► NXDOMAIN / Blocked
  SignalBrowser.app (X + YouTube tabs) ──► 127.0.0.1:41937 CONNECT Proxy (auth + WebKit PID check + allowlist)
        │  ├──► Local SQLite Verdict Cache (~/Library/Application Support/SignalBrowser/signal_verdicts.db)
        │  └──► Jev System-1 API -> OpenRouter -> Gemini Flash fallback (.env keys)
```

---

## 2. Repo Layout (`macos/` Subfolder)

All macOS code lives strictly under `macos/`, mirroring `android/`:

```text
focus-lockdown/
├── .env                         # Shared API keys (TYPESAFE_API_KEY, OPENROUTER_API_KEY, GOOGLE_API_KEY)
├── focus.py                     # Unified root CLI
├── config/
│   ├── blocklist.yaml           # Shared domain & package blocklist
│   └── criteria.yaml            # Shared AI screening rubric & thresholds
├── tools/
│   └── config.py                # Shared env & YAML helpers
├── android/                     # Android APK & CLI
└── macos/
    ├── signal-daemon/           # SwiftPM executable: local DNS blocker + authenticated CONNECT proxy
    ├── signal-browser/          # SwiftPM native AppKit + WKWebView app (X + Desktop YouTube)
    ├── sync.py                  # macOS build, dev runner, verifier, and lockdown generator
    └── dist/                    # Gitignored build artifacts (.app bundle, daemon binary, lockdown scripts)
```

---

## 3. Component Breakdown

### 3.1 `macos/signal-daemon` (Local DNS Blocker + Authenticated HTTP CONNECT Proxy)

Single Swift 6 executable (`/usr/local/libexec/signal-daemon`) with two modes:
- **Dev mode (`--proxy-only`):** Runs only the HTTP `CONNECT` proxy on `127.0.0.1:41937` as the current user so Stage 1 can be tested with zero root privileges.
- **Lockdown mode (root LaunchDaemon):**
  1. Binds UDP + TCP `127.0.0.1:53` (DNS filter) and TCP `127.0.0.1:41937` (HTTP `CONNECT` proxy), then drops privileges via `setgid`/`setuid` to dedicated service user `_signalproxy` so `pf` can allow `_signalproxy` outbound DNS/DoH while blocking the daily user.
  2. **DNS Filter (`127.0.0.1:53`):** Matches queried domain against `blocklist.yaml` (`global_dns_blocks` + `vpn_per_app_blocks` + `mask.icloud.com`, `mask-h2.icloud.com`, `use-application-dns.net`, `tiktokcdn.com`, `cdninstagram.com`, `twimg.com`, `ytimg.com`). Matched domains receive instant `NXDOMAIN`; everything else forwards to upstream DNS (`1.1.1.1` / `8.8.8.8`).
  3. **Authenticated HTTP `CONNECT` Proxy (`127.0.0.1:41937`):**
     - **Gate 1 — Auth Token:** Verifies `Proxy-Authorization: Basic <base64(signalbrowser:<token>)>`.
     - **Gate 2 — Caller Process Check (`--strict-caller`):** Inspects macOS loopback socket table via `libproc` (`proc_listallpids` + `proc_pidfdinfo`) to verify the connecting peer process is `com.apple.WebKit.Networking` (blocking `curl`, Chrome, Safari, Firefox, Python).
     - **Gate 3 — Strict Host Allowlist:** Permits `CONNECT` only to X, YouTube, required OAuth/CAPTCHA hosts, and classifier API hosts (never Instagram, TikTok, or arbitrary domains).
     - **Clean Upstream Dial:** Resolves allowlisted hosts via HTTPS DoH (`https://1.1.1.1/dns-query`), opens a TCP tunnel to the resolved IP:443, and pipes raw TLS bytes bidirectionally (zero TLS MITM, zero custom root certs).

### 3.2 `macos/signal-browser` (Native macOS `WKWebView` App)

- **Bundle ID:** `com.focus.signalbrowser` (installed at `/Applications/SignalBrowser.app`, owned by `root:wheel`).
- **Anti-Impulse UI:** Strictly two tabs — **X** (`https://x.com/home`) and **YouTube** (`https://www.youtube.com/`), Back/Forward/Reload controls, and a read-only live verdict counter (`Allowed · Hidden`). No URL bar, no Settings, no Pause button, `webView.isInspectable = false`.
- **Per-App Proxy:** Configures `WKWebsiteDataStore.default().proxyConfigurations` with `Network.ProxyConfiguration(httpCONNECTProxy: 127.0.0.1:41937)` + bundled credential so login cookies persist while all WebView traffic flows through `signal-daemon`.
- **Domain Fence:** Exact parity with Android's `DomainFence.kt` (blocks `/explore`, `/i/grok`, `/shorts`, and non-allowlisted hosts).
- **Desktop + Mobile CSS/JS Injection (`inject.js`):** Extends the Android filter script with desktop YouTube selectors (`ytd-rich-item-renderer`, `ytd-video-renderer`, `ytd-compact-video-renderer`, `ytd-reel-shelf-renderer`, `ytd-rich-shelf-renderer[is-shorts]`, `ytd-comments#comments`, `#secondary #related`, `.ytp-ce-element`, `.ytp-endscreen-content`, Shorts nav link) and desktop X sidebar/ad stripping.
- **SQLite Cache + Classifier Parity:** Exact SQLite schema (`signal_verdicts.db` in `~/Library/Application Support/SignalBrowser/`) and exact `ResilientClassifierClient` chain (`JevClassifierClient` -> `OpenRouterClassifierClient` -> `GeminiFlashClassifierClient`) reading bundled `criteria.json` and `.env` keys baked at build time.

### 3.3 Lockdown Layer (`.mobileconfig` + `pf` + `focusadmin` Account)

Generated into `macos/dist/lockdown/` by `python3 focus.py macos generate-lockdown`:
1. **`focus-browsers.mobileconfig`:** Enforces `URLBlocklist`, `DnsOverHttpsMode: off`, and `allowCloudPrivateRelay: false` across Chrome, Firefox, Brave, Arc, Edge, and Safari. Installed once via **System Settings -> General -> Device Management**.
2. **`com.focus.lockdown.pf`:** Kernel `pf` anchor dropping outbound port `53`/`853` and known public DoH IPs (`1.1.1.1`, `8.8.8.8`, `9.9.9.9`, etc.) for all users except `root`, `_mdnsresponder`, and `_signalproxy`.
3. **`install_lockdown.sh` / `rollback_lockdown.sh`:** Admin scripts to create `_signalproxy`, install `/usr/local/libexec/signal-daemon` and `/Applications/SignalBrowser.app` (`root:wheel`), load LaunchDaemons, point system DNS at `127.0.0.1` + `/etc/hosts`, and safely verify/rollback everything before demoting `alharkan` to Standard under `focusadmin`.

---

## 4. Verification Gates & Safe Rollback

| Stage | Deliverable | Verification Gate |
| :--- | :--- | :--- |
| **1. Build & Verify App + Proxy** | `signal-daemon` + `SignalBrowser.app` via `python3 focus.py macos build` | Live Jev classifier test passes; `signal-daemon` rejects unauthorized `curl` & `instagram.com`; `SignalBrowser.app` loads X & YouTube via proxy and hides noise/Shorts/Explore |
| **2. Install Lockdown (still Admin)** | `install_lockdown.sh` + `focus-browsers.mobileconfig` | Chrome, Safari, `curl`, and `curl --doh-url` fail on X/YouTube/Instagram/TikTok; Google Docs/Drive, GitHub, Cursor, and `SignalBrowser.app` all work cleanly |
| **3. Account Separation** | Create `focusadmin`, verify `alharkan` dev tools without `sudo`, demote `alharkan` to Standard | `alharkan` cannot unload daemons, edit `pf`, remove profiles, or edit `SignalBrowser.app`, while daily coding works cleanly |
