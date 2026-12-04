#!/usr/bin/env python3
"""
Read-only helper that copies API keys from ../.env and the screening rubric from
../config/criteria.yaml into extension/local_defaults.json (gitignored).

Does NOT modify any file outside signal-filter-extension/.
"""

from __future__ import annotations

import json
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parent
PARENT_REPO = ROOT.parent
ENV_PATH = PARENT_REPO / ".env"
CRITERIA_PATH = PARENT_REPO / "config" / "criteria.yaml"
OUT_PATH = ROOT / "extension" / "local_defaults.json"


def parse_dotenv(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in {"'", '"'}:
            val = val[1:-1]
        values[key] = val
    return values


def main() -> None:
    env = parse_dotenv(ENV_PATH)
    criteria: dict = {}
    if CRITERIA_PATH.exists():
        loaded = yaml.safe_load(CRITERIA_PATH.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            criteria = loaded

    thresholds = criteria.get("thresholds") or {}
    payload = {
        "apiKeys": {
            "typesafe": env.get("TYPESAFE_API_KEY", ""),
            "openrouter": env.get("OPENROUTER_API_KEY", ""),
            "google": env.get("GOOGLE_API_KEY", ""),
        },
        "rubric": {
            "provider": str(criteria.get("provider", "jev")),
            "fallbackProvider": str(criteria.get("fallback_provider", "openrouter")),
            "jevModel": str(criteria.get("jev_model", "jev-latest")),
            "openrouterModel": str(criteria.get("openrouter_model", "google/gemini-3.8-flash")),
            "geminiModel": str(criteria.get("gemini_model", "gemini-3.8-flash")),
            "showTopicBadge": bool(criteria.get("show_topic_badge", False)),
            "minRelevance": float(thresholds.get("min_relevance", 0.20)),
            "borderlineFloor": float(thresholds.get("borderline_floor", 0.10)),
            "maxNoise": float(thresholds.get("max_noise", 0.55)),
            "minSignalScore": float(thresholds.get("min_signal_score", 0.40)),
            "allowMatchingTopic": bool(thresholds.get("allow_matching_topic", True)),
            "escalateBorderline": bool(thresholds.get("escalate_borderline", False)),
            "topics": dict(criteria.get("topics") or {}),
            "signalCriteria": list(criteria.get("signal_criteria") or []),
            "includeInstructions": str(criteria.get("include_instructions", "")),
            "excludeInstructions": str(criteria.get("exclude_instructions", "")),
        },
    }

    OUT_PATH.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")

    configured_keys = [name for name, val in payload["apiKeys"].items() if val]
    topic_count = len(payload["rubric"]["topics"])
    print(f"Wrote {OUT_PATH.relative_to(ROOT)}")
    print(f"  Configured API keys : {', '.join(configured_keys) if configured_keys else 'none'}")
    print(f"  Primary / fallback  : {payload['rubric']['provider']} / {payload['rubric']['fallbackProvider']}")
    print(f"  Topics synced       : {topic_count}")


if __name__ == "__main__":
    main()
