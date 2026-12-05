"""Shared configuration paths, YAML/env loaders, and classifier test helpers."""

from __future__ import annotations

import json
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG_DIR = ROOT / "config"
CRITERIA_YAML = CONFIG_DIR / "criteria.yaml"
ENV_FILE = ROOT / ".env"

ARCHIVE_DIR = ROOT / "archive"
BLOCKLIST_YAML = ARCHIVE_DIR / "blocklist.yaml"
ANDROID_DIR = ARCHIVE_DIR / "android-lockdown"
MACOS_DIR = ARCHIVE_DIR / "macos-lockdown"


def load_env() -> dict[str, str]:
    env: dict[str, str] = {}
    if ENV_FILE.exists():
        for raw in ENV_FILE.read_text().splitlines():
            line = raw.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def _parse_scalar(val: str):
    v = val.strip().strip('"').strip("'")
    low = v.lower()
    if low == "true":
        return True
    if low == "false":
        return False
    try:
        if "." in v:
            return float(v)
        return int(v)
    except ValueError:
        return v


def parse_simple_yaml(path: Path) -> dict:
    """Parse our flat/1-level-nested YAML configs without external dependencies."""
    try:
        import yaml  # type: ignore

        return yaml.safe_load(path.read_text()) or {}
    except ImportError:
        pass

    result: dict = {}
    current_key: str | None = None
    for raw in path.read_text().splitlines():
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip(" "))
        stripped = line.strip()
        if indent == 0:
            if ":" in stripped:
                k, v = stripped.split(":", 1)
                k, v = k.strip(), v.strip()
                if v == "":
                    current_key = k
                    result[k] = None
                else:
                    current_key = None
                    result[k] = _parse_scalar(v)
        elif current_key is not None:
            if stripped.startswith("- "):
                if result[current_key] is None:
                    result[current_key] = []
                result[current_key].append(_parse_scalar(stripped[2:].strip()))
            elif ":" in stripped:
                if result[current_key] is None:
                    result[current_key] = {}
                k, v = stripped.split(":", 1)
                result[current_key][k.strip()] = _parse_scalar(v.strip())
    return result


def run(cmd: list[str], cwd: Path | None = None, check: bool = True) -> subprocess.CompletedProcess:
    print(f"$ {' '.join(cmd)}")
    return subprocess.run(cmd, cwd=str(cwd) if cwd else None, check=check)


def test_classifier() -> None:
    """Run live Jev classifier smoke tests against config/criteria.yaml."""
    env = load_env()
    cfg = parse_simple_yaml(CRITERIA_YAML)
    api_key = env.get("TYPESAFE_API_KEY")
    if not api_key:
        print("TYPESAFE_API_KEY not found in .env", file=sys.stderr)
        sys.exit(1)

    samples = [
        ("SIGNAL", "Platform: X | Text: Deep dive on KV-cache quantization and paged attention latency tradeoffs on H100s."),
        ("NOISE", "Platform: X | Text: OMG you won't believe what this celebrity just said in this viral clapback thread!!"),
    ]
    thresholds = cfg["thresholds"]
    for label, state in samples:
        t0 = time.time()
        payload = {
            "model": cfg.get("jev_model", "jev-latest"),
            "state": state,
            "questions": {
                "is_relevant": {"type": "noul", "instructions": cfg["include_instructions"]},
                "is_noise": {"type": "noul", "instructions": cfg["exclude_instructions"]},
                "topic": {"type": "choice", "criteria": cfg["topics"]},
                "signal": {"type": "score", "criteria": cfg["signal_criteria"]},
            },
        }
        req = urllib.request.Request(
            "https://api.typesafe.ai/v1/systemone",
            data=json.dumps(payload).encode(),
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as r:
            ans = json.loads(r.read().decode())["answers"]
        dt = int((time.time() - t0) * 1000)
        rel = ans["is_relevant"]["noul"]
        noise = ans["is_noise"]["noul"]
        topic = ans["topic"]["choice"]
        sig = ans["signal"]["score"]
        topic_matched = thresholds.get("allow_matching_topic", True) and topic.lower() != "other"
        allow = (
            noise <= thresholds["max_noise"]
            and (
                (topic_matched and (rel >= thresholds["borderline_floor"] or sig >= 0.15))
                or rel >= thresholds["min_relevance"]
                or sig >= thresholds["min_signal_score"]
            )
        )
        print(f"[{label}] ({dt}ms) allow={allow} topic={topic} rel={rel:.2f} noise={noise:.2f} sig={sig:.2f}")


if __name__ == "__main__":
    test_classifier()
