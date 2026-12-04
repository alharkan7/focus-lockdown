# Signal Filter — Chrome Extension (X & LinkedIn)

Self-contained Manifest V3 Chrome Extension that filters low-signal posts, removes ads, and strips distracting UI from your real logged-in **X (`x.com`)** and **LinkedIn (`linkedin.com`)** feeds—with zero macOS daemons, proxies, or system lockdown.

Reads `../.env` and `../config/criteria.yaml` read-only (via `sync_defaults.py`) and never modifies any files outside `signal-filter-extension/`.

---

## Features

- **Multi-Platform (X + LinkedIn):** One unified extension with independent per-site toggles and isolated per-platform content scripts (`x.js` and `linkedin.js`) sharing your API keys, rubric, and verdict cache.
- **Home-Feed-Only AI Screening (default):**
  - **X:** Screens `/` and `/home`—leaving profiles, search results, opened threads (`/status/`), bookmarks, and lists unfiltered.
  - **LinkedIn:** Screens `/` and `/feed`—leaving Jobs (`/jobs/`), profiles (`/in/`), Messaging, Notifications, My Network, search, and opened post threads untouched.
- **Instant Ad Removal Everywhere:** Frame-0 CSS + DOM detection hides promoted/sponsored posts on X and LinkedIn (plus LinkedIn display ads and in-feed puzzle cards) without spending API calls—while safely ignoring organic posts that mention getting "promoted".
- **Resilient Classifier Chain:** Ports your **Jev (Typesafe System-1) → OpenRouter → Gemini Flash** pipeline with 6-way bounded concurrency and `chrome.storage.local` verdict caching (up to 5,000 entries, 30-day pruning via `chrome.alarms`, auto-cleared when the rubric changes).
- **Zero Blank Gaps:** Collapses hidden X posts to `1px` invisible blocks for TanStack Virtual and cleanly hides filtered LinkedIn feed cards with `display: none`.
- **Native Right-Sidebar Signal Card:**
  - **X:** Replaces Trending / Who to Follow with a pinned **Signal Filter** card matched to the exact width of X's Search pill.
  - **LinkedIn:** Replaces LinkedIn News / Today's Puzzles / display ads in the right rail with a sticky LinkedIn-themed **Signal Filter** card (light & dark mode aware).
- **In-Browser Controls:** Click the toolbar icon to pause AI filtering, toggle ad/distraction blocking, **Peek Hidden Posts** (dimly reveal filtered posts with topic badges to audit rubric strictness), clear the cache, or open **Settings & Rubric** (including per-site toggles, a **Live Classifier Sandbox** for X and LinkedIn, and JSON import/export).
- **Standalone Mac App Mode:** Works inside Chrome's **Save and share → Install…** Dock apps for X and LinkedIn too.

---

## Project Layout

```text
signal-filter-extension/
├── README.md
├── .gitignore                 # Ignores extension/local_defaults.json (API keys)
├── sync_defaults.py           # Optional read-only sync from ../.env & ../config/criteria.yaml
└── extension/                 # Load THIS folder in chrome://extensions
    ├── manifest.json          # MV3 manifest (scoped to x.com, twitter.com, linkedin.com, classifier APIs)
    ├── icons/                 # 16px, 48px, 128px PNG icons
    ├── shared/
    │   ├── defaults.js        # Default settings, rubric schema, SHA-256 rubric hashing
    │   └── classifier.js      # Jev -> OpenRouter -> Gemini Flash resilient client
    ├── background/
    │   └── service-worker.js  # Stateless MV3 SW: verdict cache, 6x concurrency, per-site badge
    ├── content/
    │   ├── x.css              # X: Frame-0 ad collapse, 1px virtualizer hide, reel lock, sidebar card
    │   ├── x.js               # X: Isolated-world feed observer, Search-pill-matched card, Home gating
    │   ├── linkedin.css       # LinkedIn: Screening states, display ad/distraction hiding, sticky rail card
    │   └── linkedin.js        # LinkedIn: Classic & SDUI post detection, Promoted filter, Jobs-safe gating
    ├── popup/                 # Toolbar popup (live stats, site pill & quick toggles)
    └── options/               # Full Settings & Rubric editor + X/LinkedIn Live Classifier Sandbox
```

---

## Setup & Usage

1. **Sync your existing repo keys & rubric (optional):**
   ```bash
   python3 signal-filter-extension/sync_defaults.py
   ```
   Writes a gitignored `extension/local_defaults.json` that automatically seeds `chrome.storage.local` on install. *(Alternatively, skip this and paste API keys directly in the extension's Settings page.)*

2. **Load unpacked in Chrome (or Brave / Arc / Edge):**
   - Open `chrome://extensions`
   - Enable **Developer mode** (top-right)
   - Click **Load unpacked** and select `signal-filter-extension/extension`
   - *(If upgrading from the older `x-filter-extension` folder, remove that entry first.)*

3. **Open `https://x.com/home` or `https://www.linkedin.com/feed/`:**
   - Ads and right-sidebar distractions hide immediately and the **Signal Filter** card shows live topic counts.
   - Click the toolbar icon anytime to view live **Kept / Filtered / Ads / Cached** counts or toggle **AI Content Filter** / **Peek Hidden Posts**.

---

## Updating Your Rubric

- **Directly in Chrome:** Click the extension icon → **Settings & Rubric**, edit topics/instructions/thresholds, test X or LinkedIn posts in the **Live Classifier Sandbox**, and click **Save Settings** (automatically clears cached verdicts and re-screens open X and LinkedIn tabs).
- **Or from `../config/criteria.yaml` / `../.env`:**
  ```bash
  python3 signal-filter-extension/sync_defaults.py
  ```
  Then open **Settings & Rubric** and click **Sync Repo Config** (no extension reload needed).
