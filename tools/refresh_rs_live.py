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

UPDATE (Kauser's order, 2026-12-01): the RS-matched channels from
the wider BDTv list (110 channels, RS_RESOLVE below) are now kept
current by THIS bot too — a second pass writes RS's current link for
each of them. The pass skips the 20 managed channels above (their
own logic already handles them), skips FTPBD mains and panel-2122
mains, only ever writes a link RS itself currently publishes, and
is skipped entirely when the RsLive-Go playlists parse to fewer
than 50 entries.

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

# Kauser's standing NEVER_TOUCH rule: no bot may ever change these
# channels' links, whatever the source. (The RS pass once replaced
# T Sports 1's own server link with an RS link — 2026-12-01.)
NEVER_TOUCH_NAMES = {"Btv HD"}
NEVER_TOUCH_PREFIXES = ("T Sports",)


def never_touch(name):
    return name in NEVER_TOUCH_NAMES or any(
        name.startswith(p) for p in NEVER_TOUCH_PREFIXES)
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



# ------------------------------------------------------------------
# Second pass (2026-12-01): keep the wider RS-matched set current.
# ------------------------------------------------------------------
RS_GO_CONFIG_URL = ("https://raw.githubusercontent.com/rsbd80/RsLive-Go/"
                    "main/data/config.json")
RS_GO_FALLBACK = [
    "https://raw.githubusercontent.com/sm-monirulislam/Tapmad-Auto-Update/refs/heads/main/tapmad_playlist.m3u",
    "https://raw.githubusercontent.com/sm-monirulislam/Toffee-Auto-Update/refs/heads/main/toffee_playlist.m3u",
    "https://raw.githubusercontent.com/sm-monirulislam/AynaOTT-Auto-Update/refs/heads/main/aynaott_playlist.m3u",
    "https://raw.githubusercontent.com/sm-monirulislam/JagoBD-Auto-Update/refs/heads/main/jagobd_playlist.m3u",
    "https://raw.githubusercontent.com/iptv-org/database-api/raw/refs/heads/gh-pages/streams/bd.m3u",
    "https://raw.githubusercontent.com/iptv-org/database-api/raw/refs/heads/gh-pages/streams/in.m3u",
    "https://raw.githubusercontent.com/jannatulbusra000/Sports-Playlist/refs/heads/main/Sports.m3u",
]

RS_RESOLVE = {
  "ch-1794659697502-0": "t sports",
  "ch-1794166482825-1": "a sports hd",
  "ch-1794166482825-58": "fox sports 1",
  "ch-1794480957543": "tnt sport 1",
  "ch-1794166482825-31": "asian tv",
  "ch-1794166482825-38": "atn bangla",
  "ch-1794166482825-40": "atn news",
  "ch-1794166482825-34": "rtv",
  "ch-1794166482825-47": "channel 9",
  "ch-1794166482825-314": "channel i",
  "ch-1794166482825-276": "channel news asia",
  "ch-1794480848276": "ekhon tv",
  "ch-1794166482825-43": "independent tv",
  "ch-1794166482825-11": "matribhumi tv",
  "ch-1794166482825-52": "news 24 bd",
  "ch-1794166482825-55": "ntv",
  "ch-1794415721404": "peace tv bangla",
  "ch-1794743491015": "sa tv",
  "ch-1794166482825-59": "star news",
  "ch-1794495162971": "9x jalwa",
  "ch-1794166482825-32": "ananda tv",
  "ch-1794166482825-264": "awsn tv",
  "ch-1794166482825-44": "ayna tv",
  "ch-1794166482825-269": "bangla tv",
  "ch-1794166482825-26": "bijoy tv",
  "ch-1794166482825-37": "boishakhi tv",
  "ch-1794166482825-267": "channel s",
  "ch-1794507501306": "dangal 2",
  "ch-1794415515812": "dangal tv",
  "ch-1794166482825-273": "desh tv",
  "ch-1794166482825-80": "discovery",
  "ch-1794166482825-33": "ekushey tv",
  "ch-1794166482825-28": "g series",
  "ch-1794166482825-266": "global tv",
  "ch-1794166482825-291": "hum",
  "ch-1794166482825-292": "hum masala",
  "ch-1794166482825-293": "hum sitaray",
  "ch-1794166482825-272": "islamic tv",
  "ch-1794415679660": "madani channel bangla",
  "ch-1794166482825-42": "mohona tv",
  "ch-1794166482825-29": "movie bangla",
  "ch-1794166482825-39": "my tv",
  "ch-1794166482825-271": "nexus tv",
  "ch-1794166482825-268": "rajdhani tv",
  "ch-1794166482825-18": "sananda tv",
  "ch-1794166482825-24": "sangeet bangla",
  "ch-1794166482825-230": "sonar bangla",
  "ch-1794166482825-64": "sony entertainment television hd",
  "ch-1794166482825-65": "sony max 2",
  "ch-1794166482825-295": "sony sab hd",
  "ch-1794166482825-50": "thikana",
  "ch-1794166482825-305": "tlc hd",
  "ch-1794166482825-260": "toffee movies",
  "ch-1794166482825-259": "toffee tv",
  "ch-1794166482825-277": "trt world",
  "ch-1794166482825-289": "zee anmol",
  "ch-1794166482825-86": "alankar tv",
  "ch-1794166482825-89": "asianet movies",
  "ch-1794166482825-91": "b4u bhojpuri plus",
  "ch-1794415632665": "b4u kadak",
  "ch-1794166482825-92": "b4u movies",
  "ch-1794166482825-93": "bhojpuri cinema",
  "ch-1794166482825-118": "colors cineplex",
  "ch-1794166482825-126": "epic bhojpuri digital",
  "ch-1794166482825-127": "etv cinema",
  "ch-1794166482825-137": "goldmines",
  "ch-1794415588924": "goldmines movies",
  "ch-1794166482825-148": "indywood tv",
  "ch-1794166482825-150": "kairali we",
  "ch-1794166482825-151": "kcm india",
  "ch-1794166482825-71": "khushboo bangla",
  "ch-1794166482825-157": "maha movie",
  "ch-1794166482825-158": "mahua play",
  "ch-1794166482825-159": "manoranjan grand",
  "ch-1794166482825-160": "manoranjan movies",
  "ch-1794166482825-171": "movie punjab",
  "ch-1794166482825-182": "nh bollyflix",
  "ch-1794166482825-183": "nh tamil gold",
  "ch-1794166482825-194": "pitaara",
  "ch-1794166482825-195": "pocket films",
  "ch-1794166482825-197": "public movies",
  "ch-1794166482825-198": "punjabi shorts",
  "ch-1794166482825-224": "shemaroo josh",
  "ch-1794166482825-225": "shubh cinema tv",
  "ch-1794166482825-231": "soneri cinema",
  "ch-1794166482825-236": "south station",
  "ch-1794166482825-239": "star maa movies hd",
  "ch-1794166482825-240": "studio one +",
  "ch-1794166482825-242": "thalaa tv",
  "ch-1794166482825-243": "the movie club",
  "ch-1794166482825-245": "tolly tv",
  "ch-1794166482825-255": "zb cinema",
  "ch-1794166482825-302": "zee cafe",
  "ch-1794166482825-256": "zee cinema hd",
  "ch-1794166482825-313": "&tv hd",
  "ch-1794166482825-281": "cgtn",
  "ch-1794166482825-311": "discovery turbo",
  "ch-1794166482825-278": "dw",
  "ch-1794166482825-280": "france 24",
  "ch-1794166482825-312": "investigation discovery hd",
  "ch-1794166482825-279": "russia today",
  "ch-1794166482825-284": "saudi quran",
  "ch-1794166482825-283": "saudi sunnah",
  "ch-1794166482825-308": "sony bbc earth hd",
  "ch-1794166482825-290": "zing",
  "ch-1794166482825-68": "b4u music",
  "ch-1794507563689": "balle balle hd",
  "ch-1794166482825-67": "music india",
  "ch-1794252486660": "yrf music",
  "ch-1794166482825-287": "discovery kids"
}


def clean_rs_go_name(name):
    s = (name or "").strip()
    prev = None
    while prev != s:
        prev = s
        s = re.sub(r"\s*(\([^()]*\)|\[[^\[\]]*\])\s*$", "", s).strip()
    return re.sub(r"\s+", " ", s).lower()


def load_rs_go_links():
    """(by_clean_name -> link, total) from the RsLive-Go playlists —
    the same source set the site's proxy resolves from."""
    try:
        cfg = json.loads(fetch(RS_GO_CONFIG_URL, timeout=30)
                         .decode("utf-8", "ignore"))
        urls = [p.get("url") for p in (cfg.get("playlists") or [])
                if p.get("url")]
    except Exception:
        urls = []
    if not urls:
        urls = list(RS_GO_FALLBACK)
    by_name = {}
    total = 0
    for u in urls:
        try:
            text = fetch(u, timeout=40).decode("utf-8", "ignore")
        except Exception:
            continue
        pending = None
        for raw in text.splitlines():
            line = raw.strip()
            if line.startswith("#EXTINF"):
                pending = line.rsplit(",", 1)[-1].strip()
            elif line.startswith("#"):
                continue
            elif line and pending:
                key = clean_rs_go_name(pending)
                if key and key not in by_name:
                    by_name[key] = unwrap(clean_url(line))
                total += 1
                pending = None
    return by_name, total


def refresh_rs_matched(channels):
    """Write RS's current link for the RS_RESOLVE channels."""
    by_go, total = load_rs_go_links()
    print(f"RsLive-Go playlists: {total} entries")
    if total < 50:
        print("RS-matched pass skipped: RsLive-Go sources look broken")
        return 0
    by_id = {c["id"]: c for c in channels if c.get("id")}
    changed = 0
    for ch_id, key in RS_RESOLVE.items():
        ch = by_id.get(ch_id)
        if not ch:
            continue
        if ch["name"] in MANAGED:
            continue  # the bot's own logic above handles these
        if never_touch(ch["name"]):
            continue  # Kauser's NEVER_TOUCH channels
        cur = clean_url(ch.get("url") or "")
        if FTPBD_MARK in host_of(cur) or PANEL_MARK in host_of(cur):
            continue  # never touch FTPBD or panel mains
        link = by_go.get(key)
        if link and link != cur:
            ch["url"] = link
            changed += 1
            print(f"- RS-matched {ch['name']}: link updated from RS")
    print(f"RS-matched links updated: {changed}")
    return changed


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
        if never_touch(name):
            continue
        ch = by_name.get(name)
        if not ch:
            print(f"- {name}: NOT IN DB")
            continue
        result = process_channel(ch, rs_by)
        print(f"- {name}: {result}")
        if result.startswith("UPDATED"):
            changed += 1
    print(f"channels updated: {changed}")
    try:
        changed += refresh_rs_matched(channels)
    except Exception as e:
        print(f"RS-matched pass failed, skipped: {e}")
    if changed:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(db, f, ensure_ascii=False, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
