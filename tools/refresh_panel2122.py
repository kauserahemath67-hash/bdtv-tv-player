#!/usr/bin/env python3
"""Refresh panel 103.151.60.162:2122 links in channels.json.

FIXED version (Kauser's order, 2026-11-30). The original script only
rewrote token= values, which left the 28 offline panel channels stuck:
their links were refreshed but the channels stayed OFFLINE and a
channel whose panel stream id changed was never followed. This version
keeps the original token refresh for every panel URL and adds real
management for those 28 channels:

- Each run fetches the panel's public /watch/list (fresh session token
  + stream list) and resolves every managed channel to a panel stream —
  first by the stream id already present in its DB link, then by name.
- The managed channel's main URL is rebuilt with the fresh token,
  following the stream if the panel reassigned its id; status is set
  ONLINE.
- HARD GUARD: a channel whose current main URL is an FTPBD link is
  skipped entirely (Kauser's standing order).
- A replaced panel main is NOT demoted to backup (stale token); a
  replaced non-panel main becomes the backup.
- Channels outside the managed set keep the original behaviour: only
  the token inside their panel URLs is refreshed, nothing else moves.
- If the panel is unreachable, returns no token, or lists fewer than
  50 streams, the file is left untouched and the script exits non-zero.

UPDATE (Kauser's order, 2026-12-01): the managed set is no longer only
the hardcoded 28 names. Any channel whose MAIN url is a panel URL is
fully managed too — the hardcoded list missed panel-main channels such
as Sony Max, Animal Planet, Jalsha Movies SD, Colors Bangla HD,
Unite8 SD1 and Star Sports 2 DL, so when the panel reassigns one of
their stream ids the bot never followed and the link silently rotted.
Resolution also gained a drift guard: if the stream id in a channel's
link now belongs to a differently-named stream while a stream matching
the channel's name exists under another id, the name match wins.

UPDATE (Kauser's order, 2026-12-01, later the same day): this one
Action now also keeps the other two proxy groups' DB links current —
Pass 3 rewrites FTPBD-main channels to the FTPBD panel's OWN current
link (resolved live via the panel's action=stream redirect, matched
by channel name with the DB stream id as fallback), and Pass 4
rewrites the 110 RS-matched channels to RS's current link. Both
passes only ever write the source's own current URL, skip silently
when their source is unreachable, and never blank a link. The panel
passes above are unchanged, and the separate RS Live Channel bot is
not touched.

Usage: python3 refresh_panel2122.py data/channels.json
"""
import json
import re
import sys
import urllib.parse
import urllib.request

PANEL_HOST = "103.151.60.162:2122"
LIST_URL = "http://" + PANEL_HOST + "/watch/list"
PANEL_URL_RE = re.compile(
    r"^https?://" + re.escape(PANEL_HOST) + r"/play/([^/]+)/([^?]+)"
    r"(?:\?(.*))?$")
TOKEN_RE = re.compile(r"token=[^&\"'\s]+")
FTPBD_MARK = "ftpbd"

# The 28 offline channels whose only source is this panel.
MANAGED = [
    "KSA Sport 1", "SKYNET SPORTS", "ThePapare 1", "ThePapare 2",
    "BBC World", "Colors HD", "Colors Infinity HD", "Enter 10 Bangla",
    "Hum Sitary", "Ruposhi Bangla", "Sony SET HD", "Sun Bangla HD",
    "HBO HD", "Hits", "HITS MOVIES", "Movies Now HD",
    "Star Gold", "Star Gold 2 HD", "STAR GOLD HD",
    "History 18", "Travelxp HD",
    "Disney International", "Disney Jr", "Nat Geo Wild HD",
    "Nick", "Nickelodeon", "SONIC", "WWE 24/7",
]

# DB name (normalised) -> extra panel names (normalised).
ALIASES = {
    "enter10bangla": ["enterr10bangla"],
}


def norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def host_of(url: str) -> str:
    try:
        return urllib.parse.urlparse(url).netloc.lower()
    except Exception:
        return ""


def fetch_panel():
    req = urllib.request.Request(LIST_URL, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    token = data.get("token")
    streams = data.get("channels") or []
    if not token or not isinstance(token, str):
        raise RuntimeError("panel list response has no token")
    if len(streams) < 50:
        raise RuntimeError(f"panel list looks broken: {len(streams)} streams")
    by_id, by_name = {}, {}
    for c in streams:
        cid, nm = c.get("id"), c.get("name") or ""
        if cid:
            by_id[str(cid)] = c
            if nm:
                by_name.setdefault(norm(nm), c)
    return token, by_id, by_name


def panel_parts(url: str):
    """(stream_id, file, query) if url is a panel play URL, else None."""
    m = PANEL_URL_RE.match(url or "")
    if not m:
        return None
    return m.group(1), m.group(2), m.group(3) or ""


def build_url(template_url: str, stream_id: str, token: str) -> str:
    parts = panel_parts(template_url)
    if parts:
        _old_id, fname, query = parts
        params = dict(urllib.parse.parse_qsl(query, keep_blank_values=True))
    else:
        fname, params = "web.m3u8", {"device": "web-l86rzfyp"}
    params["token"] = token
    return f"http://{PANEL_HOST}/play/{stream_id}/{fname}?" + \
        urllib.parse.urlencode(params)


def name_entry_for(ch, by_name):
    """Panel stream matching the channel's name (or a known alias)."""
    for k in [norm(ch["name"])] + ALIASES.get(norm(ch["name"]), []):
        if k in by_name:
            return by_name[k]
    return None


def stream_matches_channel(entry, ch) -> bool:
    """True if the panel stream's name matches the channel's name."""
    if not entry:
        return False
    keys = [norm(ch["name"])] + ALIASES.get(norm(ch["name"]), [])
    return norm(entry.get("name") or "") in keys


def manage_channel(ch, token, by_id, by_name):
    """Resolve one managed channel to its panel stream and refresh its
    main link + status. Returns a short report string."""
    cur = (ch.get("url") or "").strip()
    backup = (ch.get("backup_url") or "").strip()
    # HARD GUARD: never touch a channel whose main is an FTPBD link.
    if FTPBD_MARK in host_of(cur):
        return "skipped (FTPBD main — never touched)", False

    id_entry = None
    for u in (cur, backup):
        p = panel_parts(u)
        if p and p[0] in by_id:
            id_entry = by_id[p[0]]
            break
    name_entry = name_entry_for(ch, by_name)

    entry = id_entry
    drift_note = ""
    if (name_entry is not None and id_entry is not None
            and str(name_entry["id"]) != str(id_entry["id"])
            and not stream_matches_channel(id_entry, ch)):
        # The id in the DB link now belongs to a differently-named
        # stream, but a stream carrying this channel's name exists —
        # the panel reassigned ids; follow the name.
        entry = name_entry
        drift_note = (f" (id drift: link id was {id_entry['id']} "
                      f"'{id_entry.get('name')}', followed name to "
                      f"{name_entry['id']})")
    elif entry is None:
        entry = name_entry
    if entry is None:
        return "not in panel list — unchanged", False

    stream_id = str(entry["id"])
    template = cur if panel_parts(cur) else (backup if panel_parts(backup) else "")
    new_url = build_url(template, stream_id, token)

    changed = False
    notes = []
    if new_url != cur:
        if cur and not panel_parts(cur):
            ch["backup_url"] = cur  # non-panel main becomes the backup
        ch["url"] = new_url
        changed = True
        notes.append("main link refreshed from panel")
    if str(ch.get("status", "")).upper() != "ONLINE":
        ch["status"] = "ONLINE"
        changed = True
        notes.append("status ONLINE")
    return (("UPDATED: " if changed else "ok: ") +
            (", ".join(notes) if notes else "already fresh") +
            drift_note), changed



# ------------------------------------------------------------------
# Pass 3 + 4 (2026-12-01): FTPBD + RS link upkeep in the same Action.
# ------------------------------------------------------------------
import urllib.error

FTPBD_BASE = "http://live.ftpbdlive.com:8080"
RS_CONFIG_URL = ("https://raw.githubusercontent.com/rsbd80/RsLive-Go/"
                 "main/data/config.json")
RS_FALLBACK_PLAYLISTS = [
    "https://raw.githubusercontent.com/sm-monirulislam/Tapmad-Auto-Update/refs/heads/main/tapmad_playlist.m3u",
    "https://raw.githubusercontent.com/sm-monirulislam/Toffee-Auto-Update/refs/heads/main/toffee_playlist.m3u",
    "https://raw.githubusercontent.com/sm-monirulislam/AynaOTT-Auto-Update/refs/heads/main/aynaott_playlist.m3u",
    "https://raw.githubusercontent.com/sm-monirulislam/JagoBD-Auto-Update/refs/heads/main/jagobd_playlist.m3u",
    "https://raw.githubusercontent.com/iptv-org/database-api/raw/refs/heads/gh-pages/streams/bd.m3u",
    "https://raw.githubusercontent.com/iptv-org/database-api/raw/refs/heads/gh-pages/streams/in.m3u",
    "https://raw.githubusercontent.com/jannatulbusra000/Sports-Playlist/refs/heads/main/Sports.m3u",
]
LOVELY_PREFIX = "https://stream-through-spark.lovable.app/api/proxy?u="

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


def fetch_text(url, timeout=25):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", "ignore"), resp.geturl()


def fetch_json(url, timeout=25):
    text, _ = fetch_text(url, timeout)
    return json.loads(text)


def _tokens(s):
    s = (s or "").lower()
    s = re.sub(r"\b(fhd|hd|sd|1080p|720p|480p)\b", " ", s)
    s = re.sub(r"[^a-z0-9]+", " ", s)
    stop = {"tv", "channel", "live", "bangla", "bd"}
    return sorted({t for t in s.split() if t and t not in stop})


def match_ftpbd_stream(channel_name, db_stream_id, streams):
    """Port of the proxy's staged FTPBD matcher."""
    want = _tokens(channel_name)
    if not want:
        return None
    key = " ".join(want)
    loose = " ".join(t for t in want if t not in ("ten", "national"))
    exact, loosemap = {}, {}
    for s in streams:
        tk = _tokens(s.get("name"))
        if not tk:
            continue
        k = " ".join(tk)
        exact.setdefault(k, s)
        loosemap.setdefault(
            " ".join(t for t in tk if t not in ("ten", "national")), s)
    if key in exact:
        return exact[key]
    if loose and loose in loosemap:
        return loosemap[loose]
    wset = set(want)
    subset = [s for s in streams if set(_tokens(s.get("name"))) <= wset]
    if len(subset) == 1:
        return subset[0]
    if db_stream_id:
        for s in streams:
            if str(s.get("stream_id")) == str(db_stream_id):
                return s
    return None


def ftpbd_db_stream_id(url):
    m = re.search(r"[?&]id=(\d+)", url or "")
    if m:
        return m.group(1)
    m = re.search(r"/(\d{1,6})\.m3u8", url or "")
    return m.group(1) if m else None


def refresh_ftpbd_links(channels):
    """Rewrite FTPBD-main channels to the panel's current link."""
    cats = fetch_json(FTPBD_BASE + "/dvlwebtv.php?action=get_live_categories")
    cat_list = cats.get("data") or []
    streams = []
    for cat in cat_list:
        cid = cat.get("category_id")
        if cid is None:
            continue
        data = fetch_json(FTPBD_BASE +
                          "/dvlwebtv.php?action=get_live_streams&category_id=" +
                          str(cid))
        streams.extend(data.get("data") or [])
    if len(streams) < 30:
        print(f"FTPBD pass skipped: panel listed only {len(streams)} streams")
        return 0
    changed = 0
    for ch in channels:
        cur = (ch.get("url") or "").strip()
        if "ftpbdlive.com" not in host_of(cur):
            continue
        entry = match_ftpbd_stream(ch["name"], ftpbd_db_stream_id(cur), streams)
        if not entry:
            print(f"- FTPBD {ch['name']}: no panel match — unchanged")
            continue
        api = (FTPBD_BASE + "/dvlwebtv.php?action=stream&type=live&id=" +
               str(entry["stream_id"]) + "&ext=m3u8")
        try:
            _text, final_url = fetch_text(api, timeout=20)
        except Exception as e:
            print(f"- FTPBD {ch['name']}: resolve failed ({e}) — unchanged")
            continue
        if final_url and final_url != api and ".m3u8" in final_url \
                and final_url != cur:
            ch["url"] = final_url
            changed += 1
            print(f"- FTPBD {ch['name']}: link updated from panel")
    print(f"FTPBD links updated: {changed}")
    return changed


def clean_rs_name(name):
    s = (name or "").strip()
    prev = None
    while prev != s:
        prev = s
        s = re.sub(r"\s*(\([^()]*\)|\[[^\[\]]*\])\s*$", "", s).strip()
    return re.sub(r"\s+", " ", s).lower()


def unwrap_rs_link(u):
    if u.startswith(LOVELY_PREFIX):
        try:
            inner = urllib.parse.unquote(u[len(LOVELY_PREFIX):].split("&")[0])
            if inner.startswith("http"):
                return inner
        except Exception:
            pass
    return u


def refresh_rs_links(channels):
    """Rewrite the RS-matched channels to RS's current link."""
    try:
        cfg = fetch_json(RS_CONFIG_URL)
        urls = [p.get("url") for p in (cfg.get("playlists") or []) if p.get("url")]
    except Exception:
        urls = []
    if not urls:
        urls = list(RS_FALLBACK_PLAYLISTS)
    by_name = {}
    total = 0
    for u in urls:
        try:
            text, _ = fetch_text(u, timeout=30)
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
                key = clean_rs_name(pending)
                if key and key not in by_name:
                    by_name[key] = unwrap_rs_link(line)
                total += 1
                pending = None
    if total < 50:
        print(f"RS pass skipped: only {total} entries parsed")
        return 0
    by_id = {c["id"]: c for c in channels if c.get("id")}
    changed = 0
    for ch_id, key in RS_RESOLVE.items():
        ch = by_id.get(ch_id)
        if not ch:
            continue
        link = by_name.get(key)
        if link and link != (ch.get("url") or ""):
            ch["url"] = link
            changed += 1
            print(f"- RS {ch['name']}: link updated from RS")
    print(f"RS links updated: {changed} (RS entries parsed: {total})")
    return changed


def main() -> int:
    path = sys.argv[1] if len(sys.argv) > 1 else "data/channels.json"
    try:
        token, by_id, by_name = fetch_panel()
    except Exception as e:
        print(f"ABORT: panel list unavailable — nothing written. ({e})")
        return 1
    print(f"panel list: {len(by_id)} streams, fresh token fetched")

    with open(path, encoding="utf-8") as f:
        doc = json.load(f)
    channels = doc["channels"] if isinstance(doc, dict) else doc

    # Pass 1 (original behaviour): refresh the token inside every
    # panel URL in the file.
    refreshed = 0
    for ch in channels:
        for field in ("url", "backup_url"):
            val = ch.get(field)
            if val and PANEL_HOST in val and "token=" in val:
                new_val, n = TOKEN_RE.subn("token=" + token, val)
                if n and new_val != val:
                    ch[field] = new_val
                    refreshed += n
    print(f"token refreshed in {refreshed} panel URL(s)")

    # Pass 2 (the fix): fully manage the panel-sourced channels — the
    # hardcoded charter set PLUS every channel whose main URL is a
    # panel URL (2026-12-01: the bot must set links for all of them,
    # not only the original 28).
    by_db_name = {c["name"]: c for c in channels}
    managed_names = []
    seen = set()
    for name in MANAGED:
        if name not in seen:
            managed_names.append(name)
            seen.add(name)
    dynamic = 0
    for ch in channels:
        if ch["name"] in seen:
            continue
        if panel_parts((ch.get("url") or "").strip()):
            managed_names.append(ch["name"])
            seen.add(ch["name"])
            dynamic += 1
    print(f"managed set: {len(managed_names)} channels "
          f"({len(MANAGED)} charter + {dynamic} panel-main)")

    managed_changed = 0
    for name in managed_names:
        ch = by_db_name.get(name)
        if not ch:
            print(f"- {name}: NOT IN DB")
            continue
        result, changed = manage_channel(ch, token, by_id, by_name)
        print(f"- {name}: {result}")
        if changed:
            managed_changed += 1
    print(f"managed channels updated: {managed_changed}")

    # Pass 3 + 4 (2026-12-01): FTPBD + RS link upkeep. Each pass is
    # independent — a failure in one never blocks the other or the
    # panel work above.
    extra_changed = 0
    try:
        extra_changed += refresh_ftpbd_links(channels)
    except Exception as e:
        print(f"FTPBD pass failed, skipped: {e}")
    try:
        extra_changed += refresh_rs_links(channels)
    except Exception as e:
        print(f"RS pass failed, skipped: {e}")

    if refreshed or managed_changed or extra_changed:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(doc, f, indent=2, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
