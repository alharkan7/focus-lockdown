#!/usr/bin/env python3
"""
Builds a patched official X (NewX) Android APK combining:
  1. Crimera's Piko patches (Remove ads, Hide who to follow, Hide Discover more,
     Hide premium upsell, Disable video player scrolling, Filter posts by keyword) via Morphe CLI
  2. Our custom Home-feed-only AI content filter (Jev -> OpenRouter -> Gemini Flash + SQLite cache)
     synced read-only from ../../.env and ../../config/criteria.yaml.

Does NOT modify any file outside android-patches/x/.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parent
PARENT_REPO = ROOT.parent.parent
VENDOR_DIR = ROOT / "vendor"
WORK_DIR = ROOT / "work"
DIST_DIR = ROOT / "dist"
RUNTIME_SRC = ROOT / "runtime" / "src"
RUNTIME_STUB = ROOT / "runtime" / "stub"
PATCHER_SRC = ROOT / "patcher" / "SignalApkPatcher.java"

MORPHE_CLI_URL = "https://github.com/MorpheApp/morphe-desktop/releases/download/v2.4.0/morphe-desktop-2.4.0-all.jar"
PIKO_MPP_URL = "https://github.com/crimera/piko/releases/download/v3.12.0-dev.6/patches-3.12.0-dev.6.mpp"

DEFAULT_PIKO_PATCHES = [
    "NewX: Remove ads",
    "NewX: Filter posts by keyword",
    "NewX: Hide who to follow",
    "NewX: Hide Discover more",
    "NewX: Hide premium upsell",
    "NewX: Disable video player scrolling",
]


def parse_dotenv(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k, v = k.strip(), v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in {"'", '"'}:
            v = v[1:-1]
        values[k] = v
    return values


def find_android_sdk() -> Path:
    candidates = [
        os.environ.get("ANDROID_HOME"),
        os.environ.get("ANDROID_SDK_ROOT"),
        "/opt/homebrew/share/android-commandlinetools",
        str(Path.home() / "Library" / "Android" / "sdk"),
    ]
    for c in candidates:
        if c and Path(c).exists():
            return Path(c)
    raise SystemExit("Android SDK not found. Set ANDROID_HOME or install android-commandlinetools.")


def find_latest_tool(sdk: Path, tool_name: str) -> Path:
    bt_dir = sdk / "build-tools"
    if bt_dir.exists():
        versions = sorted(bt_dir.iterdir(), reverse=True)
        for v in versions:
            candidate = v / tool_name
            if candidate.exists():
                return candidate
    found = shutil.which(tool_name)
    if found:
        return Path(found)
    raise SystemExit(f"Could not locate {tool_name} in {bt_dir}")


def find_android_jar(sdk: Path) -> Path:
    platforms = sdk / "platforms"
    if platforms.exists():
        for p in sorted(platforms.iterdir(), reverse=True):
            jar = p / "android.jar"
            if jar.exists():
                return jar
    raise SystemExit(f"Could not locate android.jar under {platforms}")


def find_default_apkm() -> Path | None:
    downloads = Path.home() / "Downloads"
    matches = sorted(
        downloads.glob("com.twitter.android_*.apkm"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    return matches[0] if matches else None


def ensure_vendor_bins() -> tuple[Path, Path]:
    VENDOR_DIR.mkdir(parents=True, exist_ok=True)
    morphe_cli = VENDOR_DIR / "morphe-cli.jar"
    piko_mpp = VENDOR_DIR / "piko-dev.mpp"
    if not morphe_cli.exists():
        print("Downloading Morphe CLI...")
        subprocess.run(["curl", "-fsSL", MORPHE_CLI_URL, "-o", str(morphe_cli)], check=True)
    if not piko_mpp.exists():
        print("Downloading Piko NewX patches...")
        subprocess.run(["curl", "-fsSL", PIKO_MPP_URL, "-o", str(piko_mpp)], check=True)
    return morphe_cli, piko_mpp


def java_escape(s: str) -> str:
    return (
        s.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\n", "\\n")
        .replace("\r", "\\r")
    )


def generate_signal_config(gen_dir: Path, home_feed_only: bool) -> dict:
    env = parse_dotenv(PARENT_REPO / ".env")
    criteria_path = PARENT_REPO / "config" / "criteria.yaml"
    criteria = yaml.safe_load(criteria_path.read_text(encoding="utf-8")) if criteria_path.exists() else {}
    thresholds = criteria.get("thresholds") or {}
    topics = dict(criteria.get("topics") or {})
    signal_criteria = list(criteria.get("signal_criteria") or [])

    cfg = {
        "provider": str(criteria.get("provider", "jev")),
        "fallbackProvider": str(criteria.get("fallback_provider", "openrouter")),
        "jevModel": str(criteria.get("jev_model", "jev-latest")),
        "openrouterModel": str(criteria.get("openrouter_model", "google/gemini-3.8-flash")),
        "geminiModel": str(criteria.get("gemini_model", "gemini-3.8-flash")),
        "minRelevance": float(thresholds.get("min_relevance", 0.20)),
        "borderlineFloor": float(thresholds.get("borderline_floor", 0.10)),
        "maxNoise": float(thresholds.get("max_noise", 0.55)),
        "minSignalScore": float(thresholds.get("min_signal_score", 0.40)),
        "allowMatchingTopic": bool(thresholds.get("allow_matching_topic", True)),
        "escalateBorderline": bool(thresholds.get("escalate_borderline", False)),
        "topics": topics,
        "signalCriteria": signal_criteria,
        "includeInstructions": str(criteria.get("include_instructions", "")),
        "excludeInstructions": str(criteria.get("exclude_instructions", "")),
        "homeFeedOnly": home_feed_only,
    }
    config_hash = hashlib.sha256(json.dumps(cfg, sort_keys=True).encode("utf-8")).hexdigest()[:16]

    out_file = gen_dir / "com" / "focus" / "xsignal" / "SignalConfig.java"
    out_file.parent.mkdir(parents=True, exist_ok=True)

    topic_lines = "\n".join(
        f'        t.put("{java_escape(str(k))}", "{java_escape(str(v))}");'
        for k, v in topics.items()
    )
    sig_lines = "\n".join(
        f'        s.add("{java_escape(str(item))}");' for item in signal_criteria
    )

    java_src = f'''package com.focus.xsignal;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

final class SignalConfig {{
    static final boolean ENABLED = true;
    static final boolean HOME_FEED_ONLY = {"true" if home_feed_only else "false"};
    static final String CONFIG_HASH = "{config_hash}";

    static final String TYPESAFE_API_KEY = "{java_escape(env.get("TYPESAFE_API_KEY", ""))}";
    static final String OPENROUTER_API_KEY = "{java_escape(env.get("OPENROUTER_API_KEY", ""))}";
    static final String GOOGLE_API_KEY = "{java_escape(env.get("GOOGLE_API_KEY", ""))}";

    static final String PROVIDER = "{java_escape(cfg["provider"])}";
    static final String FALLBACK_PROVIDER = "{java_escape(cfg["fallbackProvider"])}";
    static final String JEV_MODEL = "{java_escape(cfg["jevModel"])}";
    static final String OPENROUTER_MODEL = "{java_escape(cfg["openrouterModel"])}";
    static final String GEMINI_MODEL = "{java_escape(cfg["geminiModel"])}";

    static final double MIN_RELEVANCE = {cfg["minRelevance"]};
    static final double BORDERLINE_FLOOR = {cfg["borderlineFloor"]};
    static final double MAX_NOISE = {cfg["maxNoise"]};
    static final double MIN_SIGNAL_SCORE = {cfg["minSignalScore"]};
    static final boolean ALLOW_MATCHING_TOPIC = {"true" if cfg["allowMatchingTopic"] else "false"};
    static final boolean ESCALATE_BORDERLINE = {"true" if cfg["escalateBorderline"] else "false"};

    static final String INCLUDE_INSTRUCTIONS = "{java_escape(cfg["includeInstructions"])}";
    static final String EXCLUDE_INSTRUCTIONS = "{java_escape(cfg["excludeInstructions"])}";

    static final Map<String, String> TOPICS;
    static final List<String> SIGNAL_CRITERIA;

    static {{
        LinkedHashMap<String, String> t = new LinkedHashMap<>();
{topic_lines}
        TOPICS = Collections.unmodifiableMap(t);

        ArrayList<String> s = new ArrayList<>();
{sig_lines}
        SIGNAL_CRITERIA = Collections.unmodifiableList(s);
    }}

    private SignalConfig() {{}}
}}
'''
    out_file.write_text(java_src, encoding="utf-8")

    keys_present = [
        name
        for name, k in [
            ("typesafe", env.get("TYPESAFE_API_KEY", "")),
            ("openrouter", env.get("OPENROUTER_API_KEY", "")),
            ("google", env.get("GOOGLE_API_KEY", "")),
        ]
        if k
    ]
    print(f"Generated SignalConfig.java (hash={config_hash}, keys={','.join(keys_present) or 'none'}, topics={len(topics)})")
    return cfg


def build_piko_base(
    morphe_cli: Path, piko_mpp: Path, apkm_path: Path | None, out_apk: Path, force_rebuild: bool
) -> None:
    meta_file = out_apk.with_suffix(".meta.json")
    apkm_sig = (
        f"{apkm_path.name}:{apkm_path.stat().st_size}:{int(apkm_path.stat().st_mtime)}:{piko_mpp.stat().st_size}"
        if apkm_path is not None
        else None
    )
    if not force_rebuild and out_apk.exists() and meta_file.exists():
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            patches_ok = meta.get("patches") == DEFAULT_PIKO_PATCHES
            if patches_ok and (apkm_sig is None or meta.get("sig") == apkm_sig):
                print(f"Reusing cached Piko base APK: {out_apk.relative_to(ROOT)}")
                return
        except Exception:
            pass

    if apkm_path is None:
        raise SystemExit(
            "No com.twitter.android_*.apkm found in ~/Downloads and cached piko-base.apk cannot be reused. "
            "Pass --apkm <path> explicitly."
        )

    cmd = [
        "java",
        "-jar",
        str(morphe_cli),
        "patch",
        "-f",
        "--exclusive",
        "--unsigned",
        "--striplibs=arm64-v8a",
        "-p",
        str(piko_mpp),
    ]
    for patch_name in DEFAULT_PIKO_PATCHES:
        cmd.extend(["-e", patch_name])
    report_path = WORK_DIR / "piko-report.json"
    cmd.extend(["-r", str(report_path), "-o", str(out_apk), str(apkm_path)])

    print(f"Stage 1: Running Piko patches on {apkm_path.name}...")
    subprocess.run(cmd, check=True)
    meta_file.write_text(json.dumps({"sig": apkm_sig, "patches": DEFAULT_PIKO_PATCHES}, indent=2), encoding="utf-8")


def compile_signal_dex(sdk: Path, gen_dir: Path, dex_out_dir: Path) -> Path:
    android_jar = find_android_jar(sdk)
    d8 = find_latest_tool(sdk, "d8")

    stub_classes = WORK_DIR / "stub-classes"
    runtime_classes = WORK_DIR / "runtime-classes"
    for d in (stub_classes, runtime_classes, dex_out_dir):
        if d.exists():
            shutil.rmtree(d)
        d.mkdir(parents=True, exist_ok=True)

    stub_files = sorted(str(p) for p in RUNTIME_STUB.rglob("*.java"))
    subprocess.run(
        ["javac", "--release", "11", "-cp", str(android_jar), "-d", str(stub_classes), *stub_files],
        check=True,
    )

    runtime_files = sorted(str(p) for p in RUNTIME_SRC.rglob("*.java")) + sorted(
        str(p) for p in gen_dir.rglob("*.java")
    )
    subprocess.run(
        [
            "javac",
            "--release",
            "11",
            "-cp",
            f"{android_jar}:{stub_classes}",
            "-d",
            str(runtime_classes),
            *runtime_files,
        ],
        check=True,
    )

    class_files = sorted(str(p) for p in runtime_classes.rglob("*.class"))
    subprocess.run(
        [
            str(d8),
            "--release",
            "--min-api",
            "29",
            "--lib",
            str(android_jar),
            "--output",
            str(dex_out_dir),
            *class_files,
        ],
        check=True,
    )
    dex_file = dex_out_dir / "classes.dex"
    if not dex_file.exists():
        raise SystemExit("d8 did not emit classes.dex")
    print(f"Compiled SignalAiFilter DEX ({dex_file.stat().st_size} bytes)")
    return dex_file


def inject_signal_dex(morphe_cli: Path, piko_base_apk: Path, signal_dex: Path, unsigned_out: Path) -> None:
    patcher_classes = WORK_DIR / "patcher-classes"
    patcher_classes.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["javac", "-cp", str(morphe_cli), "-d", str(patcher_classes), str(PATCHER_SRC)],
        check=True,
    )
    subprocess.run(
        [
            "java",
            "-cp",
            f"{morphe_cli}:{patcher_classes}",
            "SignalApkPatcher",
            str(piko_base_apk),
            str(signal_dex),
            str(unsigned_out),
        ],
        check=True,
    )


def ensure_keystore(keystore_path: Path) -> None:
    if keystore_path.exists():
        return
    print(f"Generating persistent local signing keystore: {keystore_path.relative_to(ROOT)}")
    subprocess.run(
        [
            "keytool",
            "-genkeypair",
            "-v",
            "-keystore",
            str(keystore_path),
            "-storetype",
            "PKCS12",
            "-alias",
            "xsignal",
            "-keyalg",
            "RSA",
            "-keysize",
            "2048",
            "-validity",
            "10000",
            "-storepass",
            "xsignal-local",
            "-keypass",
            "xsignal-local",
            "-dname",
            "CN=XSignalLocal, O=FocusApp, L=Local, C=US",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
    )


def align_and_sign(sdk: Path, unsigned_apk: Path, final_apk: Path) -> None:
    zipalign = find_latest_tool(sdk, "zipalign")
    apksigner = find_latest_tool(sdk, "apksigner")
    aligned_apk = WORK_DIR / "aligned.apk"
    keystore = WORK_DIR / "x-signal-local.keystore"
    ensure_keystore(keystore)

    DIST_DIR.mkdir(parents=True, exist_ok=True)
    subprocess.run([str(zipalign), "-f", "-p", "4", str(unsigned_apk), str(aligned_apk)], check=True)
    subprocess.run(
        [
            str(apksigner),
            "sign",
            "--ks",
            str(keystore),
            "--ks-type",
            "PKCS12",
            "--ks-key-alias",
            "xsignal",
            "--ks-pass",
            "pass:xsignal-local",
            "--key-pass",
            "pass:xsignal-local",
            "--out",
            str(final_apk),
            str(aligned_apk),
        ],
        check=True,
    )
    subprocess.run([str(apksigner), "verify", "--verbose", str(final_apk)], check=True)
    print(f"\nSigned APK ready: {final_apk}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Build Piko + AI Signal Filter X Android APK")
    parser.add_argument("--apkm", type=Path, help="Path to official com.twitter.android_*.apkm")
    parser.add_argument("--rebuild-piko", action="store_true", help="Force re-running Stage 1 Piko patches")
    parser.add_argument("--all-timelines", action="store_true", help="Also AI-filter non-Home timelines (default: Home feed only)")
    parser.add_argument("--install", action="store_true", help="Install onto connected ADB device via adb install -r")
    args = parser.parse_args()

    WORK_DIR.mkdir(parents=True, exist_ok=True)
    sdk = find_android_sdk()
    morphe_cli, piko_mpp = ensure_vendor_bins()
    apkm_path = args.apkm.expanduser().resolve() if args.apkm else find_default_apkm()

    piko_base = WORK_DIR / "piko-base.apk"
    build_piko_base(morphe_cli, piko_mpp, apkm_path, piko_base, args.rebuild_piko)

    gen_dir = WORK_DIR / "gen"
    generate_signal_config(gen_dir, home_feed_only=not args.all_timelines)

    signal_dex = compile_signal_dex(sdk, gen_dir, WORK_DIR / "signal-dex")
    unsigned_apk = WORK_DIR / "signal-unsigned.apk"
    inject_signal_dex(morphe_cli, piko_base, signal_dex, unsigned_apk)

    final_apk = DIST_DIR / "x-signal-filtered.apk"
    align_and_sign(sdk, unsigned_apk, final_apk)

    if args.install:
        print("Installing via adb install -r...")
        subprocess.run(["adb", "install", "-r", str(final_apk)], check=True)


if __name__ == "__main__":
    main()
