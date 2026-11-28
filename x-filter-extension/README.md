# X Signal Filter (macOS Chrome Extension)

Self-contained Manifest V3 Chrome Extension that filters non-preferred posts, removes ads, and strips distracting UI from your real logged-in X feed (`x.com`) — without any macOS daemon, proxy, or system lockdown.

## Features
- **Real X Login & Feed:** Works directly on your logged-in `x.com` "For You" and "Following" timelines.
- **Instant Ad Removal:** Frame-0 CSS + DOM detection hides promoted feed posts and reply ads without spending API calls.
- **AI Content Screening:** Reuses your **Jev (Typesafe System-1) → OpenRouter → Gemini Flash** resilient classifier chain and rubric from `../config/criteria.yaml`.
- **Zero Blank Gaps:** Collapses filtered tweets to `1px` invisible blocks so X's virtualizer pulls remaining posts up cleanly.
- **In-Browser Controls:** Click the extension icon to pause filtering, **Peek Hidden Posts** (audit what was filtered), clear cache, or open the full **Settings & Rubric** page (including a live classifier sandbox).
- **Standalone Mac App Mode:** In Chrome on `x.com`, click **Save and share → Install X…** — Chrome runs this extension inside the standalone Dock app window too.

## Quick Setup

1. **Sync your existing API keys & rubric (optional, already done if you ran the script):**
   ```bash
   python3 x-filter-extension/sync_defaults.py
   ```
   This reads `../.env` and `../config/criteria.yaml` (read-only) and writes a gitignored `extension/local_defaults.json` that seeds the extension automatically on load.
   *(You can also skip this and enter API keys + topics directly inside the extension's Settings page.)*

2. **Load in Chrome (or Brave / Arc / Edge):**
   - Open `chrome://extensions`
   - Toggle **Developer mode** ON (top-right)
   - Click **Load unpacked** and select:
     `x-filter-extension/extension`

3. **Open `https://x.com/home`:**
   - Ads, Explore, Grok, Trends, and Who to follow disappear immediately.
   - Posts are screened and cached locally in `chrome.storage.local` (auto-pruned at 30 days, auto-cleared when you edit your rubric).
   - Click the extension toolbar icon anytime to toggle **AI Content Filter**, **Peek Hidden Posts**, or open **Settings & Rubric**.

## Re-syncing after editing `../config/criteria.yaml` or `../.env`
Run `python3 x-filter-extension/sync_defaults.py`, then open the extension **Settings** page and click **Sync Repo Config** (no reload required).
