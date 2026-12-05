#!/usr/bin/env python3
"""
Builds a patched official LinkedIn Android app (com.linkedin.android) with:
  - Home-feed-only AI content filter (Jev -> OpenRouter -> Gemini Flash + SQLite cache)
  - Promoted/Sponsored, Puzzles, and Premium Upsell removal (Home feed & Notifications)
  - Synced read-only from ../../.env and ../../config/criteria.yaml

Pulls stock split APKs directly from a connected Android phone via ADB (cached under work/stock/),
patches base.apk DEX bytecode, zipaligns & signs all splits with a persistent local keystore,
and optionally installs via `adb install-multiple`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parent
PARENT_REPO = ROOT.parent.parent
WORK_DIR = ROOT / "work"
STOCK_DIR = WORK_DIR / "stock"
DIST_DIR = ROOT / "dist"
RUNTIME_SRC = ROOT / "runtime" / "src"
RUNTIME_STUB = ROOT / "runtime" / "stub"
PATCHER_SRC = ROOT / "patcher" / "LinkedInApkPatcher.java"

MORPHE_CLI_URL = "https://github.com/MorpheApp/morphe-desktop/releases/download/v2.4.0/morphe-desktop-2.4.0-all.jar"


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
        for v in sorted(bt_dir.iterdir(), reverse=True):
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


def find_dexlib2_jar() -> Path:
    shared_morphe = PARENT_REPO / "android-patches" / "x" / "vendor" / "morphe-cli.jar"
    if shared_morphe.exists():
        return shared_morphe
    local_vendor = ROOT / "vendor"
    local_vendor.mkdir(parents=True, exist_ok=True)
    local_jar = local_vendor / "morphe-cli.jar"
    if not local_jar.exists():
        print("Downloading dexlib2 bundle (morphe-cli.jar)...")
        subprocess.run(["curl", "-fsSL", MORPHE_CLI_URL, "-o", str(local_jar)], check=True)
    return local_jar


def pull_stock_splits(force_pull: bool) -> list[Path]:
    STOCK_DIR.mkdir(parents=True, exist_ok=True)
    existing = sorted(STOCK_DIR.glob("*.apk"))
    if existing and (STOCK_DIR / "base.apk").exists() and not force_pull:
        print(f"Using cached stock splits in {STOCK_DIR.relative_to(ROOT)} ({len(existing)} APKs)")
        return existing

    adb = shutil.which("adb")
    if not adb:
        raise SystemExit("adb not found on PATH; cannot pull com.linkedin.android from device.")

    res = subprocess.run([adb, "shell", "pm", "path", "com.linkedin.android"], capture_output=True, text=True, check=True)
    remote_paths = [
        line.replace("package:", "", 1).strip()
        for line in res.stdout.splitlines()
        if line.strip().startswith("package:")
    ]
    if not remote_paths:
        raise SystemExit("com.linkedin.android is not installed on connected device.")

    for old in STOCK_DIR.glob("*.apk"):
        old.unlink()

    pulled: list[Path] = []
    for rp in remote_paths:
        dest = STOCK_DIR / Path(rp).name
        subprocess.run([adb, "pull", rp, str(dest)], check=True)
        pulled.append(dest)
    return sorted(pulled)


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

    out_file = gen_dir / "com" / "focus" / "lisignal" / "SignalConfig.java"
    out_file.parent.mkdir(parents=True, exist_ok=True)

    topic_lines = "\n".join(
        f'        t.put("{java_escape(str(k))}", "{java_escape(str(v))}");'
        for k, v in topics.items()
    )
    sig_lines = "\n".join(
        f'        s.add("{java_escape(str(item))}");' for item in signal_criteria
    )

    java_src = f'''package com.focus.lisignal;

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


def compile_signal_dex(android_jar: Path, d8_bin: Path, gen_dir: Path) -> Path:
    classes_dir = WORK_DIR / "runtime-classes"
    stub_classes_dir = WORK_DIR / "stub-classes"
    dex_dir = WORK_DIR / "signal-dex"
    for d in (classes_dir, stub_classes_dir, dex_dir):
        if d.exists():
            shutil.rmtree(d)
        d.mkdir(parents=True, exist_ok=True)

    stub_files = sorted(str(p) for p in RUNTIME_STUB.rglob("*.java"))
    subprocess.run(
        ["javac", "--release", "11", "-cp", str(android_jar), "-d", str(stub_classes_dir), *stub_files],
        check=True,
    )

    src_files = sorted(str(p) for p in RUNTIME_SRC.rglob("*.java")) + sorted(str(p) for p in gen_dir.rglob("*.java"))
    cp = f"{android_jar}{os.pathsep}{stub_classes_dir}"
    subprocess.run(
        ["javac", "--release", "11", "-cp", cp, "-d", str(classes_dir), *src_files],
        check=True,
    )

    class_files = sorted(str(p) for p in classes_dir.rglob("*.class"))
    subprocess.run(
        [
            str(d8_bin),
            "--min-api",
            "26",
            "--lib",
            str(android_jar),
            "--classpath",
            str(stub_classes_dir),
            "--output",
            str(dex_dir),
            *class_files,
        ],
        check=True,
    )
    dex_path = dex_dir / "classes.dex"
    if not dex_path.exists():
        raise SystemExit("d8 did not produce classes.dex")
    print(f"Compiled runtime DEX: {dex_path.stat().st_size} bytes")
    return dex_path


def run_patcher(dexlib2_jar: Path, stock_base_apk: Path, signal_dex: Path, unsigned_apk: Path) -> None:
    patcher_classes = WORK_DIR / "patcher-classes"
    if patcher_classes.exists():
        shutil.rmtree(patcher_classes)
    patcher_classes.mkdir(parents=True, exist_ok=True)

    subprocess.run(
        ["javac", "--release", "17", "-cp", str(dexlib2_jar), "-d", str(patcher_classes), str(PATCHER_SRC)],
        check=True,
    )
    subprocess.run(
        [
            "java",
            "-Xmx3g",
            "-cp",
            f"{patcher_classes}{os.pathsep}{dexlib2_jar}",
            "LinkedInApkPatcher",
            str(stock_base_apk),
            str(signal_dex),
            str(unsigned_apk),
        ],
        check=True,
    )


def strip_apk_signatures(src_apk: Path, dst_apk: Path) -> None:
    with zipfile.ZipFile(src_apk, "r") as zin, zipfile.ZipFile(dst_apk, "w") as zout:
        for info in zin.infolist():
            name = info.filename
            if name.startswith("META-INF/") and (
                name.endswith(".SF")
                or name.endswith(".RSA")
                or name.endswith(".DSA")
                or name.endswith(".EC")
                or name == "META-INF/MANIFEST.MF"
            ):
                continue
            data = zin.read(name)
            new_info = zipfile.ZipInfo(name)
            new_info.compress_type = info.compress_type
            zout.writestr(new_info, data)


def ensure_keystore() -> Path:
    ks = WORK_DIR / "li-signal-local.keystore"
    if ks.exists():
        return ks
    subprocess.run(
        [
            "keytool",
            "-genkeypair",
            "-v",
            "-keystore",
            str(ks),
            "-alias",
            "lisignal",
            "-keyalg",
            "RSA",
            "-keysize",
            "2048",
            "-validity",
            "10000",
            "-storepass",
            "lisignal123",
            "-keypass",
            "lisignal123",
            "-dname",
            "CN=LiSignalFilter, OU=Local, O=FocusApp, L=Local, ST=Local, C=US",
        ],
        check=True,
    )
    return ks


def align_and_sign(zipalign: Path, apksigner: Path, ks: Path, unsigned_apk: Path, final_apk: Path) -> None:
    aligned = WORK_DIR / f"aligned-{final_apk.name}"
    if aligned.exists():
        aligned.unlink()
    if final_apk.exists():
        final_apk.unlink()
    subprocess.run([str(zipalign), "-p", "-f", "4", str(unsigned_apk), str(aligned)], check=True)
    subprocess.run(
        [
            str(apksigner),
            "sign",
            "--ks",
            str(ks),
            "--ks-key-alias",
            "lisignal",
            "--ks-pass",
            "pass:lisignal123",
            "--key-pass",
            "pass:lisignal123",
            "--v2-signing-enabled",
            "true",
            "--v3-signing-enabled",
            "true",
            "--out",
            str(final_apk),
            str(aligned),
        ],
        check=True,
    )
    subprocess.run([str(apksigner), "verify", str(final_apk)], check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Build patched LinkedIn Android split APKs with AI Signal Filter")
    parser.add_argument("--pull-stock", action="store_true", help="Re-pull stock split APKs from connected ADB device")
    parser.add_argument("--all-screens", action="store_true", help="Also AI-filter non-Home screens (default: Home feed only)")
    parser.add_argument("--install", action="store_true", help="Install signed splits onto connected ADB device via adb install-multiple")
    parser.add_argument("--replace-stock", action="store_true", help="Uninstall existing com.linkedin.android before installing (needed once when moving off Play Store signature)")
    args = parser.parse_args()

    sdk = find_android_sdk()
    android_jar = find_android_jar(sdk)
    d8_bin = find_latest_tool(sdk, "d8")
    zipalign_bin = find_latest_tool(sdk, "zipalign")
    apksigner_bin = find_latest_tool(sdk, "apksigner")
    dexlib2_jar = find_dexlib2_jar()

    WORK_DIR.mkdir(parents=True, exist_ok=True)
    DIST_DIR.mkdir(parents=True, exist_ok=True)

    stock_splits = pull_stock_splits(args.pull_stock)
    stock_base = STOCK_DIR / "base.apk"
    if not stock_base.exists():
        raise SystemExit(f"Missing {stock_base}")

    gen_dir = WORK_DIR / "gen"
    if gen_dir.exists():
        shutil.rmtree(gen_dir)
    generate_signal_config(gen_dir, home_feed_only=not args.all_screens)

    signal_dex = compile_signal_dex(android_jar, d8_bin, gen_dir)

    unsigned_base = WORK_DIR / "base-unsigned.apk"
    run_patcher(dexlib2_jar, stock_base, signal_dex, unsigned_base)

    ks = ensure_keystore()
    signed_splits: list[Path] = []

    final_base = DIST_DIR / "base.apk"
    align_and_sign(zipalign_bin, apksigner_bin, ks, unsigned_base, final_base)
    signed_splits.append(final_base)

    for split in stock_splits:
        if split.name == "base.apk":
            continue
        final_split = DIST_DIR / split.name
        if final_split.exists() and not args.pull_stock:
            # Reuse already-signed untouched split APK for super fast ~5s rubric updates
            signed_splits.append(final_split)
            continue
        stripped = WORK_DIR / f"stripped-{split.name}"
        strip_apk_signatures(split, stripped)
        align_and_sign(zipalign_bin, apksigner_bin, ks, stripped, final_split)
        signed_splits.append(final_split)

    print(f"\nBuilt & verified {len(signed_splits)} signed split APKs in {DIST_DIR.relative_to(ROOT)}/")

    if args.install:
        adb = shutil.which("adb")
        if not adb:
            raise SystemExit("adb not found on PATH.")
        if args.replace_stock:
            print("Uninstalling existing com.linkedin.android (Play Store signature)...")
            subprocess.run([adb, "uninstall", "com.linkedin.android"], check=False)
        print("Installing patched LinkedIn splits via adb install-multiple --no-incremental -r...")
        subprocess.run([adb, "install-multiple", "--no-incremental", "-r", *(str(p) for p in signed_splits)], check=True)
        print("Installed successfully! Launch LinkedIn and inspect logs with: adb logcat -s LiSignalFilter")


if __name__ == "__main__":
    main()
