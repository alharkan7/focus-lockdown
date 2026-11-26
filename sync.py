#!/usr/bin/env python3
"""MacBook control CLI for SignalBrowser & HyperOS Lockdown."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
APP_DIR = ROOT / "signal-browser"
ASSETS_CRITERIA = APP_DIR / "app/src/main/assets/criteria.json"
CRITERIA_YAML = ROOT / "criteria.yaml"
BLOCKLIST_YAML = ROOT / "blocklist.yaml"
ENV_FILE = ROOT / ".env"
LOCAL_GRADLE = Path.home() / ".gradle/local-dist/gradle-8.11.1/bin/gradle"


def load_env() -> dict[str, str]:
    env: dict[str, str] = {}
    if ENV_FILE.exists():
        for raw in ENV_FILE.read_text().splitlines():
            line = raw.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    return env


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


def run(cmd: list[str], cwd: Path | None = None, check: bool = True) -> subprocess.CompletedProcess:
    print(f"$ {' '.join(cmd)}")
    return subprocess.run(cmd, cwd=str(cwd) if cwd else None, check=check)


def gradle_cmd() -> str:
    gradlew = APP_DIR / "gradlew"
    if gradlew.exists():
        return str(gradlew)
    if LOCAL_GRADLE.exists():
        return str(LOCAL_GRADLE)
    return "gradle"


def sync_criteria_json() -> dict:
    cfg = parse_simple_yaml(CRITERIA_YAML)
    ASSETS_CRITERIA.parent.mkdir(parents=True, exist_ok=True)
    ASSETS_CRITERIA.write_text(json.dumps(cfg, indent=2) + "\n")
    print(f"Wrote {ASSETS_CRITERIA.relative_to(ROOT)}")
    return cfg


def build_apk(release: bool = False) -> Path:
    sync_criteria_json()
    task = "assembleRelease" if release else "assembleDebug"
    run([gradle_cmd(), task], cwd=APP_DIR)
    apk = (
        APP_DIR / "app/build/outputs/apk/release/app-release.apk"
        if release
        else APP_DIR / "app/build/outputs/apk/debug/app-debug.apk"
    )
    if not apk.exists():
        raise FileNotFoundError(f"Expected APK not found at {apk}")
    print(f"Built APK: {apk} ({apk.stat().st_size / 1_048_576:.2f} MB)")
    return apk


def cmd_build(args: argparse.Namespace) -> None:
    build_apk(release=args.release)


def cmd_install(args: argparse.Namespace) -> None:
    apk = build_apk(release=args.release)
    run(["adb", "install", "-r", str(apk)])
    if args.launch:
        run(["adb", "shell", "monkey", "-p", "com.focus.signalbrowser", "-c", "android.intent.category.LAUNCHER", "1"])


def cmd_pair(args: argparse.Namespace) -> None:
    run(["adb", "pair", args.pair_addr, args.code])
    if args.connect_addr:
        run(["adb", "connect", args.connect_addr])
    run(["adb", "devices", "-l"])


def cmd_check_device(_args: argparse.Namespace) -> None:
    devs = subprocess.check_output(["adb", "devices", "-l"], text=True)
    print(devs)
    if "unauthorized" in devs:
        print("Device is unauthorized: tap 'Always allow from this computer' -> Allow on your phone.")
        sys.exit(1)
    if "\tdevice" not in devs and " device " not in devs:
        print("No authorized ADB device found.")
        sys.exit(1)
    print("--- Device Model & Android/HyperOS ---")
    run([
        "adb", "shell",
        "echo Model: $(getprop ro.product.model) \\| Android: $(getprop ro.build.version.release) \\(SDK $(getprop ro.build.version.sdk)\\) \\| OS: $(getprop ro.mi.os.version.name)"
    ], check=False)
    print("\n--- Users (Check for Dual Apps / User 999) ---")
    run(["adb", "shell", "pm", "list", "users"], check=False)
    print("\n--- Accounts Count (Must be 0 before Device Owner enrollment) ---")
    out = subprocess.check_output(["adb", "shell", "dumpsys", "account"], text=True, stderr=subprocess.STDOUT)
    for line in out.splitlines():
        if "Accounts:" in line or "Account {" in line:
            print(" ", line.strip())
    print("\n--- Banned Packages Installed Status ---")
    bl = parse_simple_yaml(BLOCKLIST_YAML)
    installed = subprocess.check_output(["adb", "shell", "pm", "list", "packages"], text=True)
    for pkg in bl.get("banned_packages", []):
        present = f"package:{pkg}" in installed
        print(f"  {pkg}: {'INSTALLED' if present else 'not installed'}")


def cmd_disable_browsers(_args: argparse.Namespace) -> None:
    for pkg in ("com.mi.globalbrowser", "com.android.browser"):
        print(f"Disabling {pkg}...")
        run(["adb", "shell", "pm", "disable-user", "--user", "0", pkg], check=False)


def cmd_sync_dns(_args: argparse.Namespace) -> None:
    env = load_env()
    api_key = env.get("NEXTDNS_API_KEY")
    profile = env.get("NEXTDNS_PROFILE_ID")
    if not api_key or not profile:
        print("Skipping NextDNS sync (set NEXTDNS_API_KEY and NEXTDNS_PROFILE_ID in .env to enable OTA global DNS sync).")
        return
    bl = parse_simple_yaml(BLOCKLIST_YAML)
    for domain in bl.get("global_dns_blocks", []):
        req = urllib.request.Request(
            f"https://api.nextdns.io/profiles/{profile}/denylist",
            data=json.dumps({"id": domain, "active": True}).encode(),
            headers={"X-Api-Key": api_key, "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                print(f"  NextDNS denylist +{domain}: HTTP {r.status}")
        except urllib.error.HTTPError as e:
            print(f"  NextDNS denylist +{domain}: HTTP {e.code} {e.read().decode()[:120]}")


def _owndroid_broadcast(action: str, api_key: str, package: str) -> None:
    cmd = [
        "adb", "shell", "am", "broadcast",
        "-a", f"com.bintianqi.owndroid.action.{action}",
        "-n", "com.bintianqi.owndroid/.ApiReceiver",
        "--es", "key", api_key,
        "--es", "package", package,
    ]
    print(f"$ adb shell am broadcast -a com.bintianqi.owndroid.action.{action} -n com.bintianqi.owndroid/.ApiReceiver --es key *** --es package {package}")
    subprocess.run(cmd, check=False)


def cmd_sync_packages(args: argparse.Namespace) -> None:
    env = load_env()
    api_key = env.get("OWNDROID_API_KEY")
    if not api_key:
        print("OWNDROID_API_KEY not set in .env.")
        print("In OwnDroid -> Settings -> API, enable API and set a key, then add OWNDROID_API_KEY=<key> to .env.")
        sys.exit(1)

    if args.unhide:
        for pkg in args.unhide:
            print(f"Unhiding {pkg} via OwnDroid ApiReceiver...")
            _owndroid_broadcast("UNHIDE", api_key, pkg)
        return

    bl = parse_simple_yaml(BLOCKLIST_YAML)
    installed = subprocess.check_output(["adb", "shell", "pm", "list", "packages", "-u"], text=True)
    for pkg in bl.get("banned_packages", []):
        if f"package:{pkg}" in installed:
            print(f"Hiding {pkg} via OwnDroid ApiReceiver...")
            _owndroid_broadcast("HIDE", api_key, pkg)
        else:
            print(f"  {pkg}: not installed (skipped)")


def cmd_export_policies(_args: argparse.Namespace) -> None:
    bl = parse_simple_yaml(BLOCKLIST_YAML)
    global_blocks = [str(d).lower().strip() for d in bl.get("global_dns_blocks", []) if d]
    vpn_blocks = [str(d).lower().strip() for d in bl.get("vpn_per_app_blocks", []) if d]
    exempted = [str(p).strip() for p in bl.get("exempted_packages", []) if p]
    banned_pkgs = [str(p).strip() for p in bl.get("banned_packages", []) if p]

    url_blocklist = sorted(set(global_blocks + vpn_blocks))
    policy = {
        "chrome_managed_config": {
            "package": "com.android.chrome",
            "DnsOverHttpsMode": "off",
            "URLBlocklist": url_blocklist,
        },
        "rethinkdns_per_app_vpn": {
            "vpn_package": "com.celzero.bravedns",
            "lockdown_exempted_packages": exempted,
            "blocked_domains_per_app": vpn_blocks,
            "blocked_domains_if_no_nextdns": url_blocklist,
        },
        "nextdns_global_denylist": global_blocks,
        "banned_packages": banned_pkgs,
    }

    out_path = ROOT / "vendor/android_policies.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(policy, indent=2) + "\n")
    print(f"Wrote {out_path.relative_to(ROOT)}\n")
    print("=== Chrome Managed Config (OwnDroid -> Applications -> Filter: Both -> Chrome -> Managed configuration) ===")
    print('  DnsOverHttpsMode : off')
    print(f'  URLBlocklist     : {json.dumps(url_blocklist, separators=(",", ":"))}')
    print("\n=== RethinkDNS Domain Rules (Configure -> Firewall -> IP & Port rules -> Domain rules) ===")
    print("  Per-app filtered platforms:", ", ".join(vpn_blocks))
    print("  Also add if NextDNS not yet set:", ", ".join(global_blocks[:8]), f"(+{max(0, len(global_blocks)-8)} more in vendor/android_policies.json)" if len(global_blocks) > 8 else "")
    print("  RethinkDNS App Bypass     : Configure -> Apps -> SignalBrowser -> Bypass DNS & Firewall")
    print("\n=== Always-On Lockdown VPN (OwnDroid -> Network -> Always-on VPN) ===")
    print("  VPN package      : com.celzero.bravedns")
    print("  Enable lockdown  : ON")


def cmd_sync_all(args: argparse.Namespace) -> None:
    cmd_install(args)
    cmd_sync_dns(args)
    env = load_env()
    if env.get("OWNDROID_API_KEY"):
        args.unhide = None
        cmd_sync_packages(args)
    else:
        print("\nSkipping OwnDroid package sync (set OWNDROID_API_KEY in .env after Device Owner enrollment).")
    print()
    cmd_export_policies(args)


def cmd_enroll_dpc(_args: argparse.Namespace) -> None:
    out = subprocess.check_output(["adb", "shell", "dumpsys", "account"], text=True, stderr=subprocess.STDOUT)
    acct_lines = [ln.strip() for ln in out.splitlines() if ln.strip().startswith("Accounts:") or ln.strip().startswith("Account {")]
    for ln in acct_lines:
        print(" ", ln)
    if any(ln.startswith("Account {") for ln in acct_lines):
        print("\nCannot enroll Device Owner yet: remove all accounts listed above first.")
        sys.exit(1)
    print("\nZero accounts confirmed! Enrolling OwnDroid as Device Owner...")
    run(["adb", "shell", "dpm", "set-device-owner", "com.bintianqi.owndroid/.Receiver"])


def cmd_test_classifier(_args: argparse.Namespace) -> None:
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


def main() -> None:
    parser = argparse.ArgumentParser(description="SignalBrowser & HyperOS Lockdown CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_build = sub.add_parser("build", help="Sync criteria.yaml and build SignalBrowser APK")
    p_build.add_argument("--release", action="store_true")
    p_build.set_defaults(func=cmd_build)

    p_inst = sub.add_parser("install", help="Build and install SignalBrowser APK via ADB")
    p_inst.add_argument("--release", action="store_true")
    p_inst.add_argument("--launch", action="store_true")
    p_inst.set_defaults(func=cmd_install)

    p_pair = sub.add_parser("pair", help="Pair and connect Android Wireless Debugging")
    p_pair.add_argument("pair_addr", help="Pairing IP:port")
    p_pair.add_argument("code", help="6-digit pairing code")
    p_pair.add_argument("connect_addr", nargs="?", help="Main Wireless debugging IP:port")
    p_pair.set_defaults(func=cmd_pair)

    p_chk = sub.add_parser("check-device", help="Inspect connected Xiaomi phone readiness")
    p_chk.set_defaults(func=cmd_check_device)

    p_dis = sub.add_parser("disable-browsers", help="Disable Mi Browser / AOSP Browser via ADB")
    p_dis.set_defaults(func=cmd_disable_browsers)

    p_dns = sub.add_parser("sync-dns", help="Push global_dns_blocks to NextDNS API")
    p_dns.set_defaults(func=cmd_sync_dns)

    p_pkgs = sub.add_parser("sync-packages", help="Hide/unhide banned_packages via OwnDroid ApiReceiver")
    p_pkgs.add_argument("--unhide", nargs="+", help="Unhide one or more package names")
    p_pkgs.set_defaults(func=cmd_sync_packages)

    p_exp = sub.add_parser("export-policies", help="Generate Chrome & RethinkDNS policy values from blocklist.yaml")
    p_exp.set_defaults(func=cmd_export_policies)

    p_all = sub.add_parser("sync-all", help="Build+install SignalBrowser, sync NextDNS, sync OwnDroid packages, export policies")
    p_all.add_argument("--release", action="store_true")
    p_all.add_argument("--launch", action="store_true")
    p_all.set_defaults(func=cmd_sync_all)

    p_dpc = sub.add_parser("enroll-dpc", help="Verify 0 accounts and enroll OwnDroid as Device Owner")
    p_dpc.set_defaults(func=cmd_enroll_dpc)

    p_test = sub.add_parser("test-classifier", help="Test live Jev verdicts against criteria.yaml")
    p_test.set_defaults(func=cmd_test_classifier)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
