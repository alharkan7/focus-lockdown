#!/usr/bin/env python3
"""Unified CLI for Focus Lockdown (Android + macOS).

Examples:
    python3 focus.py test-classifier
    python3 focus.py android build
    python3 focus.py android sync-all --launch
    python3 focus.py macos build
    python3 focus.py macos test-stage1
    python3 focus.py macos generate-lockdown
"""

from __future__ import annotations

import argparse
import importlib.util
import sys
from pathlib import Path

ARCHIVE_DIR = Path(__file__).resolve().parent
ROOT = ARCHIVE_DIR.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.config import test_classifier


def _load_platform_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Could not load module {name} from {path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def main() -> None:
    android_cli = _load_platform_module("focus_android_sync", ARCHIVE_DIR / "android-lockdown/sync.py")
    macos_cli = _load_platform_module("focus_macos_sync", ARCHIVE_DIR / "macos-lockdown/sync.py")

    parser = argparse.ArgumentParser(
        prog="focus.py",
        description="Unified control CLI for Focus Lockdown (Android & macOS)",
    )
    sub = parser.add_subparsers(dest="target", required=True)

    p_android = sub.add_parser("android", help="Android (Xiaomi HyperOS) build, ADB & lockdown commands")
    android_sub = p_android.add_subparsers(dest="cmd", required=True)
    android_cli.register_subparsers(android_sub)

    p_macos = sub.add_parser("macos", help="macOS SignalBrowser, SignalDaemon & lockdown commands")
    macos_sub = p_macos.add_subparsers(dest="cmd", required=True)
    macos_cli.register_subparsers(macos_sub)

    p_test = sub.add_parser("test-classifier", help="Test live Jev verdicts against config/criteria.yaml")
    p_test.set_defaults(func=lambda _args: test_classifier())

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
