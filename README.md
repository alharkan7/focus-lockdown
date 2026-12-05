# Signal Filter — AI Feed Filtering for X & LinkedIn

Zero-server ($0/mo hosting) AI content filtering and ad/distraction stripping for your real logged-in **X (`x.com`)** and **LinkedIn (`linkedin.com`)** feeds across **Desktop Chrome** and **Native Android Apps**.

### Active Systems

| Platform | Target | How It Works | Guide |
| :--- | :--- | :--- | :--- |
| **Desktop (Chrome / Mac App Mode)** | **X & LinkedIn** | Unified Manifest V3 Chrome Extension (`extension/unpacked/`) | [extension/README.md](extension/README.md) |
| **Android (Native X App)** | **X (`com.twitter.android`)** | Morphe CLI + Crimera Piko patches + custom DEX AI filter & video scroll lock | [android-patches/x/README.md](android-patches/x/README.md) |
| **Android (Native LinkedIn App)** | **LinkedIn (`com.linkedin.android`)** | Custom SDUI DEX patch (`SduiPagedList.addAll` + `ComponentVisitor`) + AI filter & ad stripping | [android-patches/linkedin/README.md](android-patches/linkedin/README.md) |

All active targets share **one single source of truth** under `config/criteria.yaml` and root `.env`—using the same resilient **Jev (Typesafe System-1) → OpenRouter → Gemini Flash** classifier chain, local verdict caching (30-day TTL, auto-flushed on rubric edits), and Home-feed-only screening (leaving profiles, LinkedIn Jobs, Messaging, search, and opened threads untouched).

---

## Repository Layout

```text
focus-app/
├── README.md
├── .env.example                 # Template for shared API keys (committed)
├── .env                         # Shared API keys (gitignored)
├── config/
│   └── criteria.yaml            # Single source of truth: models, topics, instructions & thresholds
├── tools/
│   └── config.py                # Shared env/YAML loader & live classifier smoke test
├── extension/                   # Chrome Extension for X & LinkedIn (desktop & Mac app mode)
│   ├── README.md
│   ├── sync_defaults.py         # Read-only sync from .env & config/criteria.yaml
│   └── unpacked/                # Load THIS folder in chrome://extensions
├── android-patches/             # Patched native Android apps (built & signed on MacBook)
│   ├── x/                       # Official X APK patcher (Morphe + Piko + DEX AI filter)
│   └── linkedin/                # Official LinkedIn split-APK patcher (SDUI DEX AI filter)
└── archive/                     # Unimplemented / archived full-device lockdown prototypes
    ├── android-lockdown/        # Earlier Android WebView SignalBrowser + HyperOS OwnDroid/RethinkDNS prototype
    ├── macos-lockdown/          # Earlier macOS WKWebView SignalBrowser + signal-daemon/pf prototype
    ├── blocklist.yaml           # Domain/package blocklist for archived lockdown prototypes
    ├── focus.py                 # CLI for archived lockdown prototypes
    └── docs/                    # Architecture specs for archived lockdown prototypes
```

---

## Shared Configuration

### 1. `.env` (API Keys — Gitignored)

Copy `.env.example` to `.env` and populate at least one classifier key:

```env
# Required (at least one classifier key)
TYPESAFE_API_KEY=...        # Primary System-1 classifier (Jev: https://api.typesafe.ai/v1/systemone)
OPENROUTER_API_KEY=...      # Fallback / System-2 escalator (e.g. google/gemini-3.8-flash)
GOOGLE_API_KEY=...          # Secondary direct Gemini Flash fallback
```

API keys are injected at build/sync time (`extension/unpacked/local_defaults.json` and `SignalConfig.java` inside each Android patcher's gitignored `work/` directory) and are never committed to git.

### 2. `config/criteria.yaml` (Shared AI Screening Rubric)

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
  AI: Artificial intelligence, LLMs, machine learning, NLP, AI agents, neural networks, RAG, multimodal AI, AI tools or demos
  Science: Physics, biology, chemistry, mathematics, neuroscience, scientific discoveries, science communication
  Research: Academic papers, preprints, benchmarks, experiments, computational communication, computational social science, digital media, fact-checking, misinformation, AI in research or education, calls for papers, PhD or lab research
  Tech: Software engineering, full-stack development, coding, systems, data engineering, developer tools, hardware, tech news
  Startups: Startups, business strategy, entrepreneurship, venture funding, accelerators, residencies, product launches, indie building
  Opportunities: Job vacancies, hiring announcements, and openings in AI engineering, machine learning, software engineering, data science, research scientist or engineer, visiting researcher, research assistant, lecturer, or founding engineer roles; scholarships, fellowships, research grants, calls for papers, internships, competitions, and career or academic opportunities
  Other: Everything else outside AI, science, research, tech, startups, business, and career/academic opportunities
```

*(See [config/criteria.yaml](config/criteria.yaml) for the full `signal_criteria`, `include_instructions`, and `exclude_instructions`, including Bahasa Indonesia noise/complaining/`julid`/engagement-bait filtering.)*

---

## Tuning Your Rubric & Pushing Updates

1. Edit [config/criteria.yaml](config/criteria.yaml):
   - **Too strict (hiding posts you want)?** Raise `max_noise` (e.g. `0.55 → 0.65`), lower `min_relevance`, or broaden `topics` / `include_instructions`.
   - **Too loose (letting fluff through)?** Lower `max_noise` (e.g. `0.55 → 0.40`), raise `min_relevance` (e.g. `0.20 → 0.40`), or tighten `exclude_instructions`.
   - **Smoke-test live against Jev:**
     ```bash
     python3 tools/config.py
     ```
2. **Push to Chrome Extension (`extension/`):**
   ```bash
   python3 extension/sync_defaults.py
   ```
   Open the extension's **Settings & Rubric** page and click **Sync Repo Config** (clears cached verdicts and re-screens open X & LinkedIn tabs immediately).
3. **Push to Patched Native X Android App (`android-patches/x/` — ~4–10s, preserves login):**
   ```bash
   python3 android-patches/x/build.py --install
   ```
4. **Push to Patched Native LinkedIn Android App (`android-patches/linkedin/` — ~5–10s, preserves login):**
   ```bash
   python3 android-patches/linkedin/build.py --install
   ```

---

## Quick Start by System

### 1. Chrome Extension — X & LinkedIn (`extension/`)
- **Home-feed AI screening:** Screens `/` & `/home` on X and `/` & `/feed` on LinkedIn while keeping LinkedIn Jobs, Messaging, Notifications, Profiles, search, and opened threads untouched.
- **Ad & distraction removal:** Hides promoted/sponsored feed posts, LinkedIn display ads & `/notifications` right-rail promoted boxes, header *"Reactivate Premium"* upsells, LinkedIn News & Puzzles, X Explore/Grok/Trending/Who to Follow, and X vertical video reel swiping.
- **Native right-sidebar Signal Filter card:** Matched to X's Search pill width on X and sticky-mounted in LinkedIn's right rail (light & dark mode aware), plus toolbar quick toggles, **Peek Hidden Posts**, per-site switches, and an X/LinkedIn **Live Classifier Sandbox**.
- **Install:**
  ```bash
  python3 extension/sync_defaults.py
  ```
  Open `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select `extension/unpacked`. See [extension/README.md](extension/README.md).

### 2. Patched Native X Android App (`android-patches/x/`)
- **Stage 1 (Morphe CLI + Crimera Piko):** Removes ads, hides *Who to follow*, *Discover more*, and *Premium upsell*, enables keyword filtering, and disables vertical video reel scrolling.
- **Stage 2 (`SignalApkPatcher` + `SignalAiFilter`):** Hooks `NewXTimelineSuccess` to drop rejected posts *before* Compose renders them strictly on Home timelines (`FOR_YOU`, `FOLLOWING`, `RANKED_FOLLOWING`, `HOME_SUBSCRIBED`) and disables video auto-advance.
- **Build, install & logs:**
  ```bash
  python3 android-patches/x/build.py --install
  adb logcat -s XSignalFilter
  ```
  See [android-patches/x/README.md](android-patches/x/README.md).

### 3. Patched Native LinkedIn Android App (`android-patches/linkedin/`)
- **Split-APK SDUI DEX patch (`LinkedInApkPatcher` + `SignalAiFilter`):** Pulls your phone's stock `com.linkedin.android` splits over USB, hooks `BaseApplication.attachBaseContext` and `SduiPagedList.addAll` (relocated into `classes9.dex`), strips Promoted/Puzzles/Premium-upsell cards, and runs Home-feed-only AI screening via LinkedIn's native `ComponentVisitor` + `TextModel.getText()`.
- **Build, install & logs:**
  ```bash
  # First-time install (replaces Play Store signature):
  python3 android-patches/linkedin/build.py --install --replace-stock

  # Subsequent rubric updates (preserves login):
  python3 android-patches/linkedin/build.py --install

  adb logcat -s LiSignalFilter
  ```
  See [android-patches/linkedin/README.md](android-patches/linkedin/README.md).

---

## Archive (`archive/`)

Earlier full-device lockdown prototypes (`SignalBrowser` WebView apps for Android/macOS, `signal-daemon`, OwnDroid/RethinkDNS/NextDNS automation, `pf` rules, and `focus.py`) are preserved untouched under `archive/` for reference, including their original specs in [archive/docs/android.md](archive/docs/android.md) and [archive/docs/macos.md](archive/docs/macos.md). They are not actively deployed.
