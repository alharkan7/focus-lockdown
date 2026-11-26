#!/usr/bin/env python3
"""macOS Control CLI for SignalBrowser.app, SignalDaemon, and Tamper-Resistant Lockdown.

Reads shared root config (blocklist.yaml, criteria.yaml, .env) without modifying Android files.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import plistlib
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import time
import uuid
from pathlib import Path

MACOS_DIR = Path(__file__).resolve().parent
ROOT = MACOS_DIR.parent
DAEMON_PKG = MACOS_DIR / "SignalDaemon"
APP_PKG = MACOS_DIR / "SignalBrowserMac"
DIST_DIR = MACOS_DIR / "dist"
LOCKDOWN_DIR = DIST_DIR / "lockdown"
TOKEN_FILE = DIST_DIR / "proxy_token.txt"

CRITERIA_YAML = ROOT / "criteria.yaml"
BLOCKLIST_YAML = ROOT / "blocklist.yaml"
ENV_FILE = ROOT / ".env"

GENERATED_SECRETS = APP_PKG / "Sources/SignalBrowserMac/GeneratedSecrets.swift"
BUNDLED_CRITERIA = APP_PKG / "Sources/SignalBrowserMac/Resources/criteria.json"
BUNDLED_BLOCKLIST = APP_PKG / "Sources/SignalBrowserMac/Resources/blocklist.json"
BUNDLED_INJECT_JS = APP_PKG / "Sources/SignalBrowserMac/Resources/inject.js"
ICON_GENERATOR = APP_PKG / "Scripts/generate_icon.swift"
DIST_DAEMON_CONFIG = DIST_DIR / "daemon_config.json"

DEFAULT_PROXY_PORT = 41937

COMPANION_DNS_BLOCKS = [
    "cdninstagram.com",
    "tiktokcdn.com",
    "tiktokv.com",
    "musical.ly",
    "twimg.com",
    "t.co",
    "ytimg.com",
    "youtube-nocookie.com",
    "mask.icloud.com",
    "mask-h2.icloud.com",
    "use-application-dns.net",
]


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


def get_or_create_proxy_token(rotate: bool = False) -> str:
    DIST_DIR.mkdir(parents=True, exist_ok=True)
    if TOKEN_FILE.exists() and not rotate:
        tok = TOKEN_FILE.read_text().strip()
        if len(tok) >= 24:
            return tok
    tok = secrets.token_urlsafe(32)
    TOKEN_FILE.write_text(tok + "\n")
    os.chmod(TOKEN_FILE, 0o600)
    return tok


def swift_escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def run(cmd: list[str], cwd: Path | None = None, check: bool = True) -> subprocess.CompletedProcess:
    print(f"$ {' '.join(cmd)}")
    return subprocess.run(cmd, cwd=str(cwd) if cwd else None, check=check)


def collect_blocked_domains() -> tuple[list[str], list[str], list[str], list[str]]:
    bl = parse_simple_yaml(BLOCKLIST_YAML)
    global_blocks = sorted(set(str(d).lower().strip() for d in bl.get("global_dns_blocks", []) if d))
    per_app_blocks = sorted(set(str(d).lower().strip() for d in bl.get("vpn_per_app_blocks", []) if d))
    browser_domains = sorted(set(global_blocks + per_app_blocks))
    dns_domains = sorted(set(browser_domains + COMPANION_DNS_BLOCKS))
    return global_blocks, per_app_blocks, browser_domains, dns_domains


def write_daemon_config(dest: Path, proxy_token: str, allow_dev_caller: bool = False) -> None:
    global_blocks, per_app_blocks, _, dns_domains = collect_blocked_domains()
    daemon_cfg = {
        "proxyPort": DEFAULT_PROXY_PORT,
        "dnsPort": 53,
        "proxyToken": proxy_token,
        "strictCaller": True,
        "allowDevCaller": allow_dev_caller,
        "blockedDomains": dns_domains,
        "proxyAllowedDomains": per_app_blocks,
        "proxyDeniedDomains": sorted(set(global_blocks + ["musical.ly"])),
        "upstreamDNS": ["1.1.1.1", "8.8.8.8"],
    }
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(daemon_cfg, indent=2) + "\n")
    os.chmod(dest, 0o600)


def write_generated_inputs(proxy_token: str, proxy_port: int) -> None:
    env = load_env()
    criteria = parse_simple_yaml(CRITERIA_YAML)
    global_blocks, per_app_blocks, _, _ = collect_blocked_domains()

    BUNDLED_CRITERIA.parent.mkdir(parents=True, exist_ok=True)
    BUNDLED_CRITERIA.write_text(json.dumps(criteria, indent=2) + "\n")
    BUNDLED_BLOCKLIST.write_text(
        json.dumps(
            {
                "global_dns_blocks": global_blocks,
                "vpn_per_app_blocks": per_app_blocks,
            },
            indent=2,
        )
        + "\n"
    )
    write_daemon_config(DIST_DAEMON_CONFIG, proxy_token=proxy_token, allow_dev_caller=True)

    swift_code = f"""// Auto-generated by macos/sync_mac.py (gitignored). Do not commit.
import Foundation

enum GeneratedSecrets {{
    static let typesafeApiKey = "{swift_escape(env.get("TYPESAFE_API_KEY", ""))}"
    static let openrouterApiKey = "{swift_escape(env.get("OPENROUTER_API_KEY", ""))}"
    static let googleApiKey = "{swift_escape(env.get("GOOGLE_API_KEY", ""))}"
    static let proxyPort: UInt16 = {proxy_port}
    static let proxyToken = "{swift_escape(proxy_token)}"
}}
"""
    GENERATED_SECRETS.write_text(swift_code)
    os.chmod(GENERATED_SECRETS, 0o600)


def assemble_app_bundle(binary_path: Path) -> Path:
    app_bundle = DIST_DIR / "SignalBrowser.app"
    if app_bundle.exists():
        shutil.rmtree(app_bundle)

    macos_dir = app_bundle / "Contents/MacOS"
    res_dir = app_bundle / "Contents/Resources"
    macos_dir.mkdir(parents=True, exist_ok=True)
    res_dir.mkdir(parents=True, exist_ok=True)

    dest_bin = macos_dir / "SignalBrowser"
    shutil.copy2(binary_path, dest_bin)
    os.chmod(dest_bin, 0o755)

    shutil.copy2(BUNDLED_CRITERIA, res_dir / "criteria.json")
    shutil.copy2(BUNDLED_BLOCKLIST, res_dir / "blocklist.json")
    shutil.copy2(BUNDLED_INJECT_JS, res_dir / "inject.js")

    icon_path = res_dir / "AppIcon.icns"
    if ICON_GENERATOR.exists():
        run(["swift", str(ICON_GENERATOR), str(icon_path)])

    info_plist = {
        "CFBundleDevelopmentRegion": "en",
        "CFBundleExecutable": "SignalBrowser",
        "CFBundleIdentifier": "com.focus.signalbrowser",
        "CFBundleInfoDictionaryVersion": "6.0",
        "CFBundleName": "SignalBrowser",
        "CFBundleDisplayName": "SignalBrowser",
        "CFBundleIconFile": "AppIcon",
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": "1.0.0",
        "CFBundleVersion": "1",
        "LSMinimumSystemVersion": "14.0",
        "NSHighResolutionCapable": True,
        "NSAppTransportSecurity": {"NSAllowsArbitraryLoads": False},
    }
    with (app_bundle / "Contents/Info.plist").open("wb") as f:
        plistlib.dump(info_plist, f)

    # Ad-hoc sign so macOS WebKit/Gatekeeper runs it cleanly without a paid cert
    run(["codesign", "--force", "--deep", "--sign", "-", str(app_bundle)])
    return app_bundle


def cmd_build(args: argparse.Namespace) -> None:
    proxy_token = get_or_create_proxy_token(rotate=args.rotate_token)
    write_generated_inputs(proxy_token=proxy_token, proxy_port=DEFAULT_PROXY_PORT)

    run(["swift", "build", "-c", "release"], cwd=DAEMON_PKG)
    run(["swift", "build", "-c", "release"], cwd=APP_PKG)

    daemon_bin = DAEMON_PKG / ".build/release/signal-daemon"
    app_bin = APP_PKG / ".build/release/SignalBrowser"
    if not daemon_bin.exists() or not app_bin.exists():
        raise FileNotFoundError("Compiled Swift binaries not found after swift build")

    DIST_DIR.mkdir(parents=True, exist_ok=True)
    dist_daemon = DIST_DIR / "signal-daemon"
    shutil.copy2(daemon_bin, dist_daemon)
    os.chmod(dist_daemon, 0o755)
    run(["codesign", "--force", "--sign", "-", str(dist_daemon)])

    app_bundle = assemble_app_bundle(app_bin)
    print(f"\nBuilt macOS artifacts:")
    print(f"  Daemon: {dist_daemon}")
    print(f"  App:    {app_bundle}")


def _build_dns_query(domain: str, txid: int = 0x1234) -> bytes:
    header = struct.pack("!HHHHHH", txid, 0x0100, 1, 0, 0, 0)
    qname = b"".join(bytes([len(p)]) + p.encode("ascii") for p in domain.split(".")) + b"\x00"
    return header + qname + struct.pack("!HH", 1, 1)


def _dns_rcode(host: str, port: int, domain: str) -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(4.0)
    try:
        sock.sendto(_build_dns_query(domain), (host, port))
        resp, _ = sock.recvfrom(4096)
        return resp[3] & 0x0F
    finally:
        sock.close()


def _proxy_connect_status(port: int, target: str, auth_token: str | None) -> str:
    s = socket.create_connection(("127.0.0.1", port), timeout=6)
    try:
        req = f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n"
        if auth_token is not None:
            cred = base64.b64encode(f"signalbrowser:{auth_token}".encode()).decode()
            req += f"Proxy-Authorization: Basic {cred}\r\n"
        req += "\r\n"
        s.sendall(req.encode())
        resp = s.recv(1024).decode(errors="replace")
        return resp.splitlines()[0] if resp else "<empty>"
    finally:
        s.close()


def _wait_for_port(port: int, proc: subprocess.Popen, timeout: float = 5.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if proc.poll() is not None:
            err = proc.stderr.read().decode(errors="replace") if proc.stderr else ""
            raise RuntimeError(f"signal-daemon exited early ({proc.returncode}): {err}")
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.25):
                return
        except OSError:
            time.sleep(0.1)
    raise TimeoutError(f"Timed out waiting for 127.0.0.1:{port}")


def cmd_test_stage1(_args: argparse.Namespace) -> None:
    app_bin = DIST_DIR / "SignalBrowser.app/Contents/MacOS/SignalBrowser"
    daemon_bin = DIST_DIR / "signal-daemon"
    if not app_bin.exists() or not daemon_bin.exists():
        print("Artifacts missing; run `python3 macos/sync_mac.py build` first.", file=sys.stderr)
        sys.exit(1)

    token = get_or_create_proxy_token()

    print("=== 1. Testing compiled Swift Classifier (live .env keys) ===")
    run([str(app_bin), "--self-test-classifier"])

    print("\n=== 2. Testing SignalDaemon Security Gates (strictCaller=true) ===")
    p_strict = subprocess.Popen(
        [str(daemon_bin), "--config", str(DIST_DAEMON_CONFIG), "--proxy-only", "--proxy-port", "41939", "--strict-caller"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        _wait_for_port(41939, p_strict)
        st_no_auth = _proxy_connect_status(41939, "x.com:443", None)
        print(f"  No auth token          -> {st_no_auth}")
        assert "407" in st_no_auth, f"Expected 407, got {st_no_auth}"

        st_python_caller = _proxy_connect_status(41939, "x.com:443", token)
        print(f"  Python caller (strict) -> {st_python_caller}")
        assert "403" in st_python_caller, f"Expected 403 for non-WebKit caller, got {st_python_caller}"
    finally:
        p_strict.terminate()
        p_strict.wait(timeout=3)

    print("\n=== 3. Testing SignalDaemon Allowlist, DoH Tunnel & DNS Blocker ===")
    p_open = subprocess.Popen(
        [
            str(daemon_bin),
            "--config", str(DIST_DAEMON_CONFIG),
            "--proxy-port", "41940",
            "--dns-port", "15353",
            "--no-strict-caller",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        _wait_for_port(41940, p_open)
        st_ig = _proxy_connect_status(41940, "instagram.com:443", token)
        print(f"  Proxy instagram.com    -> {st_ig}")
        assert "403" in st_ig, f"Expected 403 for instagram.com, got {st_ig}"

        st_tt = _proxy_connect_status(41940, "www.tiktok.com:443", token)
        print(f"  Proxy www.tiktok.com   -> {st_tt}")
        assert "403" in st_tt, f"Expected 403 for tiktok.com, got {st_tt}"

        st_x = _proxy_connect_status(41940, "x.com:443", token)
        print(f"  Proxy x.com:443        -> {st_x}")
        assert "200" in st_x, f"Expected 200 for x.com, got {st_x}"

        st_yt = _proxy_connect_status(41940, "www.youtube.com:443", token)
        print(f"  Proxy www.youtube.com  -> {st_yt}")
        assert "200" in st_yt, f"Expected 200 for youtube.com, got {st_yt}"

        for blocked in ("instagram.com", "sub.tiktok.com", "reddit.com", "streamzy.org", "x.com", "www.youtube.com", "mask.icloud.com"):
            rc = _dns_rcode("127.0.0.1", 15353, blocked)
            print(f"  DNS {blocked:<18} -> RCODE={rc} ({'NXDOMAIN' if rc == 3 else 'OTHER'})")
            assert rc == 3, f"Expected NXDOMAIN (3) for {blocked}, got {rc}"

        rc_docs = _dns_rcode("127.0.0.1", 15353, "docs.google.com")
        print(f"  DNS {'docs.google.com':<18} -> RCODE={rc_docs} ({'NOERROR' if rc_docs == 0 else 'OTHER'})")
        assert rc_docs == 0, f"Expected NOERROR (0) for docs.google.com, got {rc_docs}"
    finally:
        p_open.terminate()
        p_open.wait(timeout=3)

    print("\nALL STAGE 1 AUTOMATED CHECKS PASSED.")


def cmd_run_dev(_args: argparse.Namespace) -> None:
    app_bundle = DIST_DIR / "SignalBrowser.app"
    daemon_bin = DIST_DIR / "signal-daemon"
    if not app_bundle.exists() or not daemon_bin.exists():
        print("Build first: python3 macos/sync_mac.py build", file=sys.stderr)
        sys.exit(1)

    token = get_or_create_proxy_token()
    write_daemon_config(DIST_DAEMON_CONFIG, proxy_token=token, allow_dev_caller=True)
    print(f"Starting dev SignalDaemon (proxy-only on 127.0.0.1:{DEFAULT_PROXY_PORT})...")
    daemon = subprocess.Popen([
        str(daemon_bin),
        "--config", str(DIST_DAEMON_CONFIG),
        "--proxy-only",
        "--proxy-port", str(DEFAULT_PROXY_PORT),
        "--strict-caller",
        "--allow-dev-caller",
    ])
    try:
        _wait_for_port(DEFAULT_PROXY_PORT, daemon)
        print(f"Launching {app_bundle} via LaunchServices ... (Quit SignalBrowser or press Ctrl+C to stop)")
        app_proc = subprocess.Popen(["open", "-W", "-n", str(app_bundle)])
        app_proc.wait()
    except KeyboardInterrupt:
        pass
    finally:
        daemon.terminate()
        daemon.wait(timeout=3)


def build_mobileconfig(browser_domains: list[str]) -> bytes:
    url_patterns = []
    firefox_patterns = []
    for d in browser_domains:
        url_patterns.append(d)
        url_patterns.append(f"*.{d}")
        firefox_patterns.append(f"*://{d}/*")
        firefox_patterns.append(f"*://*.{d}/*")

    def chromium_payload(bundle_id: str, label: str) -> dict:
        return {
            "PayloadType": bundle_id,
            "PayloadVersion": 1,
            "PayloadIdentifier": f"com.focus.lockdown.{bundle_id}",
            "PayloadUUID": str(uuid.uuid5(uuid.NAMESPACE_DNS, f"focus.lockdown.{bundle_id}")).upper(),
            "PayloadDisplayName": f"{label} Focus Policy",
            "URLBlocklist": url_patterns,
            "DnsOverHttpsMode": "off",
            "BrowserGuestModeEnabled": False,
        }

    firefox_payload = {
        "PayloadType": "org.mozilla.firefox",
        "PayloadVersion": 1,
        "PayloadIdentifier": "com.focus.lockdown.org.mozilla.firefox",
        "PayloadUUID": str(uuid.uuid5(uuid.NAMESPACE_DNS, "focus.lockdown.firefox")).upper(),
        "PayloadDisplayName": "Firefox Focus Policy",
        "EnterprisePoliciesEnabled": True,
        "WebsiteFilter": {"Block": firefox_patterns},
        "DNSOverHTTPS": {"Enabled": False, "Locked": True},
    }

    restrictions_payload = {
        "PayloadType": "com.apple.applicationaccess",
        "PayloadVersion": 1,
        "PayloadIdentifier": "com.focus.lockdown.restrictions",
        "PayloadUUID": str(uuid.uuid5(uuid.NAMESPACE_DNS, "focus.lockdown.restrictions")).upper(),
        "PayloadDisplayName": "macOS Private Relay Restriction",
        "allowCloudPrivateRelay": False,
    }

    profile = {
        "PayloadType": "Configuration",
        "PayloadVersion": 1,
        "PayloadIdentifier": "com.focus.lockdown.browsers",
        "PayloadUUID": str(uuid.uuid5(uuid.NAMESPACE_DNS, "focus.lockdown.browsers.root")).upper(),
        "PayloadDisplayName": "Focus Lockdown — Browser & Relay Policy",
        "PayloadOrganization": "Focus Control Plane",
        "PayloadDescription": "Blocks distracting domains and disables browser DoH/Private Relay bypasses.",
        "PayloadScope": "System",
        "PayloadContent": [
            chromium_payload("com.google.Chrome", "Google Chrome"),
            chromium_payload("com.brave.Browser", "Brave"),
            chromium_payload("company.thebrowser.Browser", "Arc"),
            chromium_payload("com.microsoft.edgemac", "Microsoft Edge"),
            firefox_payload,
            restrictions_payload,
        ],
    }
    return plistlib.dumps(profile, fmt=plistlib.FMT_XML)


def cmd_generate_lockdown(_args: argparse.Namespace) -> None:
    LOCKDOWN_DIR.mkdir(parents=True, exist_ok=True)
    token = get_or_create_proxy_token()
    _, _, browser_domains, _ = collect_blocked_domains()

    # 1. Daemon config JSON (deployed to /etc/focus-macos/daemon_config.json)
    write_daemon_config(LOCKDOWN_DIR / "daemon_config.json", proxy_token=token, allow_dev_caller=False)

    # 2. Browser & Private Relay .mobileconfig
    (LOCKDOWN_DIR / "focus-browsers.mobileconfig").write_bytes(build_mobileconfig(browser_domains))

    # 3. Kernel pf anchor (blocks direct DNS 53/853 & public DoH IPs for daily user)
    pf_rules = """# Managed by focus-app macos/sync_mac.py
table <focus_public_dns_ips> persist { \\
  1.1.1.1, 1.0.0.1, 2606:4700:4700::1111, 2606:4700:4700::1001, \\
  8.8.8.8, 8.8.4.4, 2001:4860:4860::8888, 2001:4860:4860::8844, \\
  9.9.9.9, 149.112.112.112, 94.140.14.14, 94.140.15.15, 208.67.222.222 \\
}

# Allow root (signal-daemon) and _mdnsresponder outbound DNS & DoH
pass out quick proto { tcp udp } to any port { 53 853 } user { root _mdnsresponder }
pass out quick proto { tcp udp } to <focus_public_dns_ips> port 443 user { root _mdnsresponder }

# Allow localhost DNS queries to 127.0.0.1:53
pass out quick on lo0 proto { tcp udp } to 127.0.0.1 port 53

# Block daily user from bypassing local DNS via external port 53/853 or public DoH
block drop out quick proto { tcp udp } to any port { 53 853 }
block drop out quick proto { tcp udp } to <focus_public_dns_ips> port 443
"""
    (LOCKDOWN_DIR / "com.focus.lockdown.pf").write_text(pf_rules)

    # 4. LaunchDaemons
    daemon_plist = {
        "Label": "com.focus.signaldaemon",
        "ProgramArguments": [
            "/usr/local/libexec/signal-daemon",
            "--config", "/etc/focus-macos/daemon_config.json",
        ],
        "RunAtLoad": True,
        "KeepAlive": True,
        "StandardOutPath": "/var/log/focus-signaldaemon.log",
        "StandardErrorPath": "/var/log/focus-signaldaemon.err.log",
    }
    with (LOCKDOWN_DIR / "com.focus.signaldaemon.plist").open("wb") as f:
        plistlib.dump(daemon_plist, f)

    pf_helper = """#!/bin/bash
set -euo pipefail

# Simple atomic lock directory to prevent concurrent pfctl -f races
LOCK_DIR="/var/run/focus-apply-pf.lock"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  exit 0
fi
trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT

ANCHOR_NAME="com.focus.lockdown"
ANCHOR_FILE="/etc/pf.anchors/com.focus.lockdown"

# Ensure exactly one anchor + load anchor entry exists in /etc/pf.conf
/usr/bin/python3 - <<'PY'
from pathlib import Path
pf = Path("/etc/pf.conf")
lines = pf.read_text().splitlines()
cleaned = [l for l in lines if 'com.focus.lockdown' not in l]
while cleaned and cleaned[-1].strip() == "":
    cleaned.pop()
cleaned.append("")
cleaned.append('anchor "com.focus.lockdown"')
cleaned.append('load anchor "com.focus.lockdown" from "/etc/pf.anchors/com.focus.lockdown"')
pf.write_text("\\n".join(cleaned) + "\\n")
PY

/sbin/pfctl -E >/dev/null 2>&1 || true
/sbin/pfctl -f /etc/pf.conf >/dev/null 2>&1 || true

# Keep every active network service pinned to 127.0.0.1 ONLY while local DNS (127.0.0.1:53) is listening
if /usr/bin/nc -z 127.0.0.1 53 >/dev/null 2>&1; then
  while IFS= read -r svc; do
    [[ -z "$svc" || "$svc" == An* || "$svc" == \\** ]] && continue
    cur="$(/usr/sbin/networksetup -getdnsservers "$svc" 2>/dev/null || true)"
    if [[ "$cur" != "127.0.0.1" ]]; then
      /usr/sbin/networksetup -setdnsservers "$svc" 127.0.0.1 >/dev/null 2>&1 || true
    fi
  done < <(/usr/sbin/networksetup -listallnetworkservices)
fi
"""
    (LOCKDOWN_DIR / "apply_pf.sh").write_text(pf_helper)
    os.chmod(LOCKDOWN_DIR / "apply_pf.sh", 0o755)

    pf_plist = {
        "Label": "com.focus.pf",
        "ProgramArguments": ["/usr/local/libexec/focus-apply-pf.sh"],
        "RunAtLoad": True,
        "StartInterval": 120,
        "WatchPaths": ["/Library/Preferences/SystemConfiguration/preferences.plist"],
        "StandardOutPath": "/var/log/focus-pf.log",
        "StandardErrorPath": "/var/log/focus-pf.err.log",
    }
    with (LOCKDOWN_DIR / "com.focus.pf.plist").open("wb") as f:
        plistlib.dump(pf_plist, f)

    # 5. /etc/hosts block list entries
    hosts_lines = ["# BEGIN FOCUS-LOCKDOWN"]
    for d in sorted(set(browser_domains + ["mask.icloud.com", "mask-h2.icloud.com", "use-application-dns.net"])):
        hosts_lines.append(f"0.0.0.0 {d}")
        hosts_lines.append(f"0.0.0.0 www.{d}")
        hosts_lines.append(f":: {d}")
        hosts_lines.append(f":: www.{d}")
    hosts_lines.append("# END FOCUS-LOCKDOWN")
    (LOCKDOWN_DIR / "hosts_block.txt").write_text("\n".join(hosts_lines) + "\n")

    # 6. Install & Rollback scripts
    install_sh = f"""#!/bin/bash
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo (from your Admin account): sudo bash $0"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DIST_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ ! -x "$DIST_DIR/signal-daemon" || ! -d "$DIST_DIR/SignalBrowser.app" ]]; then
  echo "Missing built artifacts. Run 'python3 macos/sync_mac.py build' first."
  exit 1
fi

echo "[1/7] Installing /usr/local/libexec/signal-daemon and /etc/focus-macos/daemon_config.json ..."
mkdir -p /usr/local/libexec /etc/focus-macos
install -o root -g wheel -m 755 "$DIST_DIR/signal-daemon" /usr/local/libexec/signal-daemon
install -o root -g wheel -m 755 "$SCRIPT_DIR/apply_pf.sh" /usr/local/libexec/focus-apply-pf.sh
install -o root -g wheel -m 600 "$SCRIPT_DIR/daemon_config.json" /etc/focus-macos/daemon_config.json

echo "[2/7] Installing /Applications/SignalBrowser.app (owned by root:wheel) ..."
rm -rf /Applications/SignalBrowser.app
cp -R "$DIST_DIR/SignalBrowser.app" /Applications/SignalBrowser.app
chown -R root:wheel /Applications/SignalBrowser.app
chmod -R go-w /Applications/SignalBrowser.app
touch /Applications/SignalBrowser.app

echo "[3/7] Updating /etc/hosts managed block ..."
python3 - <<'PY'
from pathlib import Path
hosts = Path("/etc/hosts")
text = hosts.read_text()
start, end = "# BEGIN FOCUS-LOCKDOWN", "# END FOCUS-LOCKDOWN"
if start in text and end in text:
    pre = text.split(start, 1)[0].rstrip()
    post = text.split(end, 1)[1].lstrip()
    text = (pre + "\\n" + post).strip() + "\\n"
block = Path("{LOCKDOWN_DIR / 'hosts_block.txt'}").read_text()
hosts.write_text(text.rstrip() + "\\n\\n" + block)
PY

echo "[4/7] Installing LaunchDaemons (signal-daemon + pf) ..."
install -o root -g wheel -m 644 "$SCRIPT_DIR/com.focus.signaldaemon.plist" /Library/LaunchDaemons/com.focus.signaldaemon.plist
install -o root -g wheel -m 644 "$SCRIPT_DIR/com.focus.pf.plist" /Library/LaunchDaemons/com.focus.pf.plist
install -o root -g wheel -m 644 "$SCRIPT_DIR/com.focus.lockdown.pf" /etc/pf.anchors/com.focus.lockdown

launchctl bootout system/com.focus.signaldaemon >/dev/null 2>&1 || true
launchctl bootstrap system /Library/LaunchDaemons/com.focus.signaldaemon.plist

echo "    Waiting for signal-daemon (127.0.0.1:53 & 127.0.0.1:{DEFAULT_PROXY_PORT}) ..."
READY=0
for _ in $(seq 1 20); do
  if /usr/bin/nc -z 127.0.0.1 53 >/dev/null 2>&1 && /usr/bin/nc -z 127.0.0.1 {DEFAULT_PROXY_PORT} >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.25
done
if [[ "$READY" -ne 1 ]]; then
  echo "ERROR: signal-daemon did not come up on 127.0.0.1:53 / :{DEFAULT_PROXY_PORT}. Check /var/log/focus-signaldaemon.err.log"
  exit 1
fi

echo "[5/7] Pointing active network services DNS to 127.0.0.1 ..."
while IFS= read -r svc; do
  [[ -z "$svc" || "$svc" == An* || "$svc" == \\** ]] && continue
  networksetup -setdnsservers "$svc" 127.0.0.1 >/dev/null 2>&1 || true
done < <(networksetup -listallnetworkservices)
dscacheutil -flushcache || true
killall -HUP mDNSResponder || true

echo "[6/7] Activating kernel pf anchor ..."
launchctl bootout system/com.focus.pf >/dev/null 2>&1 || true
/usr/local/libexec/focus-apply-pf.sh
launchctl bootstrap system /Library/LaunchDaemons/com.focus.pf.plist

echo "[7/7] Staging browser policy profile in System Settings ..."
echo "  -> Open System Settings > General > Device Management and click Install on 'Focus Lockdown'."
if [[ -n "${{SUDO_USER:-}}" ]]; then
  sudo -u "$SUDO_USER" open "$SCRIPT_DIR/focus-browsers.mobileconfig" || true
else
  open "$SCRIPT_DIR/focus-browsers.mobileconfig" || true
fi

echo ""
echo "Stage 2 lockdown installed. Verify Chrome/Safari block X & YouTube and /Applications/SignalBrowser.app works before Stage 3 account separation."
"""
    (LOCKDOWN_DIR / "install_lockdown.sh").write_text(install_sh)
    os.chmod(LOCKDOWN_DIR / "install_lockdown.sh", 0o755)

    rollback_sh = """#!/bin/bash
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo (from Admin account): sudo bash $0"
  exit 1
fi

echo "[1/5] Unloading LaunchDaemons ..."
launchctl bootout system/com.focus.pf >/dev/null 2>&1 || true
launchctl bootout system/com.focus.signaldaemon >/dev/null 2>&1 || true
rm -f /Library/LaunchDaemons/com.focus.pf.plist /Library/LaunchDaemons/com.focus.signaldaemon.plist

echo "[2/5] Flushing pf anchor ..."
pfctl -a com.focus.lockdown -F all >/dev/null 2>&1 || true
rm -f /etc/pf.anchors/com.focus.lockdown

echo "[3/5] Restoring automatic DHCP DNS on all network services ..."
while IFS= read -r svc; do
  [[ -z "$svc" || "$svc" == An* || "$svc" == \\** ]] && continue
  networksetup -setdnsservers "$svc" Empty >/dev/null 2>&1 || true
done < <(networksetup -listallnetworkservices)

echo "[4/5] Cleaning /etc/hosts managed block ..."
python3 - <<'PY'
from pathlib import Path
hosts = Path("/etc/hosts")
text = hosts.read_text()
start, end = "# BEGIN FOCUS-LOCKDOWN", "# END FOCUS-LOCKDOWN"
if start in text and end in text:
    pre = text.split(start, 1)[0].rstrip()
    post = text.split(end, 1)[1].lstrip()
    hosts.write_text((pre + "\\n" + post).strip() + "\\n")
PY

dscacheutil -flushcache || true
killall -HUP mDNSResponder || true

echo "[5/5] Done. Also remove 'Focus Lockdown' in System Settings > General > Device Management."
echo "      If you demoted alharkan, restore admin with: sudo dseditgroup -o edit -a alharkan -t user admin"
"""
    (LOCKDOWN_DIR / "rollback_lockdown.sh").write_text(rollback_sh)
    os.chmod(LOCKDOWN_DIR / "rollback_lockdown.sh", 0o755)

    accounts_sh = """#!/bin/bash
set -euo pipefail

cat <<'EOF'
=== Stage 3: Tamper-Resistant Account Separation (focusadmin + Standard alharkan) ===

Follow these exact steps AFTER verifying Stage 2 works cleanly:

1. Create a new Administrator account named 'focusadmin' in:
     System Settings -> Users & Groups -> Add User -> Administrator
   Use a long random passphrase and store it with physical friction (do NOT save it in alharkan's Keychain).

2. Ensure Homebrew (if installed) stays writable by alharkan without sudo:
     if [ -d /opt/homebrew ]; then sudo chown -R alharkan:staff /opt/homebrew; fi

3. Log into 'focusadmin' (or run `su - focusadmin`) and verify you can sudo as focusadmin:
     sudo -v

4. Demote 'alharkan' from Admin to Standard user:
     sudo dseditgroup -o edit -d alharkan -t user admin

5. Log out and back into 'alharkan'. Verify:
   - `groups` no longer contains `admin`
   - `git`, `swift`, `python3`, `brew`, `Cursor`, `Ghostty`, `adb`, and `/Applications/SignalBrowser.app` work normally
   - Removing profiles, unloading daemons, flushing pf, or editing `/Applications/SignalBrowser.app` requires `focusadmin` credentials.
EOF
"""
    (LOCKDOWN_DIR / "setup_accounts.sh").write_text(accounts_sh)
    os.chmod(LOCKDOWN_DIR / "setup_accounts.sh", 0o755)

    print(f"Generated Stage 2 & Stage 3 lockdown bundle in {LOCKDOWN_DIR}:")
    for p in sorted(LOCKDOWN_DIR.iterdir()):
        print(f"  - {p.name}")


def main() -> None:
    parser = argparse.ArgumentParser(description="macOS SignalBrowser & Lockdown CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_build = sub.add_parser("build", help="Compile SignalDaemon & SignalBrowser.app from shared config + .env")
    p_build.add_argument("--rotate-token", action="store_true", help="Rotate loopback proxy authentication token")
    p_build.set_defaults(func=cmd_build)

    p_test = sub.add_parser("test-stage1", help="Verify live Swift classifier, proxy security gates, DoH tunnel & DNS blocker")
    p_test.set_defaults(func=cmd_test_stage1)

    p_dev = sub.add_parser("run-dev", help="Run SignalDaemon (proxy-only) + SignalBrowser.app for Stage 1 testing")
    p_dev.set_defaults(func=cmd_run_dev)

    p_lock = sub.add_parser("generate-lockdown", help="Generate .mobileconfig, pf anchor, LaunchDaemons & install/rollback scripts")
    p_lock.set_defaults(func=cmd_generate_lockdown)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
