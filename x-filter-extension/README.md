# X Signal Filter — macOS Chrome Extension

Self-contained Manifest V3 Chrome Extension that filters non-preferred posts, removes ads, and strips distracting UI from your real logged-in X feed (`x.com`)—with zero macOS daemons, proxies, or system lockdown.

Reads `../.env` and `../config/criteria.yaml` read-only (via `sync_defaults.py`) and never modifies any files outside `x-filter-extension/`.

---

## Features

- **Real X Login & Feeds:** Works on your logged-in `x.com` **For You** and **Following** timelines (including Google SSO).
- **Home-Feed-Only AI Screening (default):** Runs AI content filtering strictly on `/` and `/home`—profiles, search results, opened threads (`/status/`), bookmarks, and lists remain unfiltered. *(Configurable in Settings.)*
- **Instant Ad Removal Everywhere:** Frame-0 CSS + DOM leaf-node detection collapses promoted feed posts and reply ads without spending API calls.
- **Resilient Classifier Chain:** Ports your **Jev (Typesafe System-1) → OpenRouter → Gemini Flash** pipeline with 6-way bounded concurrency and `chrome.storage.local` verdict caching (up to 5,000 entries, 30-day pruning via `chrome.alarms`, auto-cleared when the rubric changes).
- **Zero Blank Gaps:** Collapses hidden posts to `1px` invisible blocks so X's TanStack virtualizer pulls remaining posts up cleanly.
- **Pinned Right-Sidebar Signal Card:** Replaces Trending / Who to Follow with a native X-themed **Signal Filter** card pinned smoothly under the Search bar on both scroll-down and scroll-up (yielding automatically when search autocomplete or modals open).
- **In-Browser Controls:** Click the toolbar icon to pause AI filtering, toggle ad/distraction blocking, **Peek Hidden Posts** (dimly reveal filtered posts with topic badges to audit rubric strictness), clear the cache, or open the full **Settings & Rubric** page (including a live classifier test sandbox and JSON import/export).
- **Standalone Mac App Mode:** In Chrome on `x.com`, choose **Save and share → Install X…**—desktop Chrome runs this extension inside the standalone Dock app window too.

---

## Project Layout

```text
x-filter-extension/
├── README.md
├── .gitignore                 # Ignores extension/local_defaults.json (API keys)
├── sync_defaults.py           # Optional read-only sync from ../.env & ../config/criteria.yaml
└── extension/                 # Load THIS folder in chrome://extensions
    ├── manifest.json          # MV3 manifest (scoped to x.com, twitter.com, classifier APIs)
    ├── icons/                 # 16px, 48px, 128px PNG icons
    ├── shared/
    │   ├── defaults.js        # Default settings, rubric schema, SHA-256 rubric hashing
    │   └── classifier.js      # Jev -> OpenRouter -> Gemini Flash resilient client
    ├── background/
    │   └── service-worker.js  # Stateless MV3 SW: verdict cache, 6x concurrency, toolbar badge
    ├── content/
    │   ├── content.css        # Frame-0 ad collapse, 1px virtualizer hide, distraction rules, sidebar card
    │   └── content.js         # Isolated-world feed observer, rAF-batched DOM updates, Home-feed gating
    ├── popup/                 # Toolbar popup (live stats + quick toggles)
    └── options/               # Full Settings & Rubric editor + Live Classifier Sandbox
```

---

## Setup & Usage

1. **Sync your existing repo keys & rubric (optional):**
   ```bash
   python3 x-filter-extension/sync_defaults.py
   ```
   Writes a gitignored `extension/local_defaults.json` that automatically seeds `chrome.storage.local` on install. *(Alternatively, skip this and paste API keys directly in the extension's Settings page.)*

2. **Load unpacked in Chrome (or Brave / Arc / Edge):**
   - Open `chrome://extensions`
   - Enable **Developer mode** (top-right)
   - Click **Load unpacked** and select `x-filter-extension/extension`

3. **Open `https://x.com/home`:**
   - Ads, Explore, Grok, Trends, and Who to Follow hide immediately.
   - Click the toolbar icon anytime to view live **Kept / Filtered / Ads / Cached** counts or toggle **AI Content Filter** / **Peek Hidden Posts**.

---

## Updating Your Rubric

- **Directly in Chrome:** Click the extension icon → **Settings & Rubric**, edit topics/instructions/thresholds, test in the **Live Classifier Sandbox**, and click **Save Settings** (automatically clears cached verdicts and re-screens open X tabs).
- **Or from `../config/criteria.yaml` / `../.env`:**
  ```bash
  python3 x-filter-extension/sync_defaults.py
  ```
  Then open **Settings & Rubric** and click **Sync Repo Config** (no extension reload needed).
