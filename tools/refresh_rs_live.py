#!/usr/bin/env python3
"""Refresh the managed channels' links from RS Live TV. ("RS Live Channel" bot)

Built for Kauser (2026-11-30). Scope is deliberately narrow:

- ONLY the 20 managed channels below are ever touched (DB name -> RS list
  names). Five of them intentionally map to RS's SD / APAC feeds at
  Kauser's order (Colors Bangla HD, Zee Bangla HD, Zee Bangla E,
  STAR Plus HD, B4U Movies).
- HARD GUARD: a channel whose current main URL is an FTPBD link
  (live.ftpbdlive.com) is skipped entirely — FTPBD links are never
  modified, replaced or removed, even when dead (Kauser's standing
  order, 2026-11-30).
- Per channel, per run:
  1. If the current main proves alive (playlist + first segment),
     keep it; just make sure the status is ONLINE.
  2. If the current main is on a Bangladesh-only host (Toffee CDN),
     it cannot be judged from a GitHub runner: rotate to RS's current
     candidate when RS offers a different one (that rotation is the
     whole point of this bot for Toffee links), keep otherwise.
  3. If the current main is dead, take the first RS candidate that
     proves alive; a candidate on a BD-only host is accepted on RS's
     authority (it cannot be verified from the runner either).
     The replaced main becomes the backup.
  4. If nothing works, the channel is left completely unchanged.
- Safety rail: if the RS sources fail to load or parse to fewer than
  50 entries, the run aborts without writing anything.

Usage: python3 refresh_rs_live.py data/channels.json
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

RS_BASE = "https://rslivetv.pages.dev"
SETTINGS_URL = RS_BASE + "/settings.json"
JSON_URL = RS_BASE + "/bd76t2s1w9.json"
JSON_KEY = "Ho1fXTZ4gNTWGfmqFUVM5xCIgXWplXE8"  # from RS's public app.js
RS_PROXY_PREFIX = "https://stream-through-spark.lovable.app/api/proxy?u="

BD_ONLY_HOSTS = ("prod-linear-media.toffeelive.com",
                 "bldcmprod-cdn.toffeelive.com",
                 "toffeelive.com")
FTPBD_MARK = "ftpbd"  # host substring of the never-touch panel
PANEL_MARK = "103.151.60.162"  # panel-2122: its session-token links only
# work for the network that minted them, so a panel main NEVER counts as
# "alive" here — it is always replaced when RS offers a candidate.

# DB name -> RS list names (normalised), in preference order.
MANAGED = {
    "AWSN TV": ["awsn tv"],
    "Ayna Tv": ["ayna tv"],
    "Jalsha Movies SD": ["jalsha movies sd"],
    "Sony Max 2": ["sony max 2", "sony max 2 hd"],
    "Sony PIX HD": ["sony pix hd"],
    "Sony SAB HD": ["sony sab hd", "sony sab"],
    "Thikana Tv": ["thikana tv"],
    "Toffee Movies": ["toffee movies"],
    "Toffee TV": ["toffee tv"],
    "Zee Anmol": ["zee anmol"],
    "Zee Cafe": ["zee cafe", "zee cafe hd"],
    "Zee Cinema": ["zee cinema hd", "zee cinema"],
    "Discovery Science": ["discovery science"],
    "B4U Music": ["b4u music"],
    "Discovery Kids": ["discovery kids"],
    # SD / APAC feeds, included at Kauser's explicit order (2026-11-30).
    "Colors Bangla HD": ["colors bangla"],
    "Zee Bangla HD": ["zee bangla"],
    "Zee Bangla E": ["zee bangla"],
    "STAR Plus HD": ["star plus"],
    "B4U Movies": ["b4u movies apac", "b4u movies"],
}


def fetch(url: str, timeout: int = 25) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def norm(name: str) -> str:
    return re.sub(r"\s+", " ", (name or "").strip().lower())


def host_of(url: str) -> str:
    try:
        return urllib.parse.urlparse(url).netloc.lower()
    except Exception:
        return ""


def unwrap(url: str) -> str:
    if url and url.startswith(RS_PROXY_PREFIX):
        return urllib.parse.unquote(url[len(RS_PROXY_PREFIX):])
    return url


def clean_url(url: str) -> str:
    url = (url or "").strip()
    if "#" in url:
        url = url.split("#", 1)[0]
    return url


def is_bd_only(url: str) -> bool:
    return host_of(url).endswith(BD_ONLY_HOSTS)


def parse_m3u(content: str, by_name: dict):
    cur = None
    for line in content.splitlines():
        line = line.strip()
        if line.startswith("#EXTINF:"):
            m = re.search(r",([^,]+)$", line)
            cur = m.group(1).strip() if m else None
        elif line and not line.startswith("#") and cur:
            url = clean_url(line)
            if url.startswith("http"):
                by_name.setdefault(norm(cur), []).append(unwrap(url))
            cur = None


def decrypt_rs_json(payload_text: str):
    """Decrypt RS's bd76t2s1w9.json using node (PBKDF2 + AES-256-GCM,
    exactly as their app.js does in the browser)."""
    node_script = (
        "const fs=require('fs'),crypto=require('crypto');"
        "const p=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));"
        "const key=crypto.pbkdf2Sync(process.argv[2],"
        "Buffer.from(p.salt,'base64'),p.iterations,32,'sha256');"
        "const data=Buffer.from(p.data,'base64');"
        "const tag=data.subarray(data.length-16);"
        "const ct=data.subarray(0,data.length-16);"
        "const d=crypto.createDecipheriv('aes-256-gcm',key,"
        "Buffer.from(p.iv,'base64'));d.setAuthTag(tag);"
        "process.stdout.write(Buffer.concat([d.update(ct),d.final()])"
        ".toString('utf8'));"
    )
    try:
        with tempfile.NamedTemporaryFile("w", suffix=".json",
                                         delete=False) as f:
            f.write(payload_text)
            tmp = f.name
        try:
            out = subprocess.run(["node", "-e", node_script, tmp, JSON_KEY],
                                 capture_output=True, text=True, timeout=60)
        finally:
            os.unlink(tmp)
        if out.returncode != 0:
            return []
        parsed = json.loads(out.stdout)
        arr = parsed if isinstance(parsed, list) else parsed.get("channels", [])
        return [c for c in arr if isinstance(c, dict)]
    except Exception:
        return []


def load_rs_sources():
    """Returns (by_name, total_entries)."""
    settings = json.loads(fetch(SETTINGS_URL).decode("utf-8", "ignore"))
    by_name = {}
    total = 0
    playlists = []
    if isinstance(settings.get("m3uPlaylists"), list):
        playlists = [p for p in settings["m3uPlaylists"]
                     if p and p.get("enabled") is not False and p.get("url")]
    for p in playlists:
        try:
            before = sum(len(v) for v in by_name.values())
            parse_m3u(fetch(p["url"], timeout=40).decode("utf-8", "ignore"),
                      by_name)
            total += sum(len(v) for v in by_name.values()) - before
        except Exception as e:
            print(f"  warn: RS playlist failed: {e}")
    try:
        arr = decrypt_rs_json(fetch(JSON_URL).decode("utf-8", "ignore"))
        for c in arr:
            url = c.get("url") or c.get("link")
            if c.get("name") and url:
                by_name.setdefault(norm(c["name"]), []).append(
                    unwrap(clean_url(str(url))))
                total += 1
    except Exception as e:
        print(f"  warn: RS json source failed: {e}")
    return by_name, total


def proves_alive(url: str) -> bool:
    """Playlist loads and its first segment downloads with real bytes."""
    try:
        body = fetch(url, timeout=15)
    except Exception:
        return False
    if len(body) == 0:
        return False
    if b"#EXTM3U" not in body[:2000]:
        return True  # direct stream with bytes flowing
    text = body.decode("utf-8", "ignore")
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    if "#EXT-X-STREAM-INF" in text:
        var = next((l for l in lines if not l.startswith("#")), None)
        if not var:
            return False
        url = urllib.parse.urljoin(url, var)
        try:
            body = fetch(url, timeout=15)
        except Exception:
            return False
        text = body.decode("utf-8", "ignore")
        lines = [l.strip() for l in text.splitlines() if l.strip()]
    seg = next((l for l in lines if not l.startswith("#")), None)
    if not seg:
        return False
    try:
        seg_body = fetch(urllib.parse.urljoin(url, seg), timeout=20)
    except Exception:
        return False
    return len(seg_body) >= 2000


def process_channel(ch, rs_by):
    name = ch["name"]
    cur = clean_url(ch.get("url") or "")
    # HARD GUARD: never touch a channel whose main is an FTPBD link.
    if FTPBD_MARK in host_of(cur):
        return "skipped (FTPBD main — never touched)"
    cands, seen = [], set()
    for key in MANAGED[name]:
        for u in rs_by.get(key, []):
            u = clean_url(unwrap(u))
            if u and u not in seen:
                seen.add(u)
                cands.append(u)
    if not cands:
        return "no RS candidate — unchanged"

    changed = False
    panel_main = PANEL_MARK in host_of(cur)
    if cur and is_bd_only(cur):
        # BD-only current: unjudgeable from the runner. Rotate to RS's
        # fresh candidate when it differs; otherwise keep.
        fresh = next((u for u in cands if u != cur), None)
        if fresh:
            ch["backup_url"] = cur
            ch["url"] = fresh
            changed = True
            note = "rotated BD-only link to RS's current one"
        else:
            note = "BD-only link already matches RS — kept"
    elif cur and not panel_main and proves_alive(cur):
        note = "current main alive — kept"
    else:
        # Current main dead, missing, or a panel-2122 session link:
        # first candidate that proves alive wins; a BD-only candidate
        # is accepted on RS's authority.
        chosen = None
        bd_accepted = False
        for u in cands:
            if u == cur or PANEL_MARK in host_of(u):
                continue
            if is_bd_only(u):
                chosen, bd_accepted = u, True
                break
            if proves_alive(u):
                chosen = u
                break
        if not chosen:
            return "no working RS candidate — unchanged"
        if cur:
            ch["backup_url"] = cur
        ch["url"] = chosen
        changed = True
        note = ("dead main replaced with RS link (BD-only, unverified "
                "from runner)" if bd_accepted else
                "dead main replaced with verified RS link")
    if str(ch.get("status", "")).upper() != "ONLINE":
        ch["status"] = "ONLINE"
        changed = True
        note += " + status ONLINE"
    return ("UPDATED: " if changed else "ok: ") + note


def main() -> int:
    path = sys.argv[1] if len(sys.argv) > 1 else "data/channels.json"
    with open(path, encoding="utf-8") as f:
        db = json.load(f)
    channels = db if isinstance(db, list) else db["channels"]
    by_name = {c["name"]: c for c in channels}

    rs_by, total = load_rs_sources()
    print(f"RS sources: {total} entries, {len(rs_by)} unique names")
    if total < 50:
        print("ABORT: RS sources look broken — nothing written.")
        return 1

    changed = 0
    for name in MANAGED:
        ch = by_name.get(name)
        if not ch:
            print(f"- {name}: NOT IN DB")
            continue
        result = process_channel(ch, rs_by)
        print(f"- {name}: {result}")
        if result.startswith("UPDATED"):
            changed += 1
    print(f"channels updated: {changed}")
    if changed:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(db, f, ensure_ascii=False, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
