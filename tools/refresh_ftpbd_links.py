#!/usr/bin/env python3
"""Keep the 55 FTPBD-main channels' DB links current.

Separate Action (Kauser's order, 2026-12-01: each source gets its own
Action). Every run reads the FTPBD panel's own stream list, matches
each FTPBD-main channel by name (the DB stream id is the fallback),
resolves the panel's action=stream redirect to the CURRENT playlist
URL and writes it into data/channels.json. Only the FTPBD panel's own
current link is ever written; when the panel is unreachable or lists
too few streams the file is left untouched.

Usage: python3 refresh_ftpbd_links.py data/channels.json
"""
import json
import re
import sys
import urllib.parse
import urllib.request


def host_of(url: str) -> str:
    try:
        return urllib.parse.urlparse(url).netloc.lower()
    except Exception:
        return ""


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


import time


def fetch_text(url, timeout=30, attempts=3):
    """Fetch with retries — the FTPBD panel is a small BD server and
    answers slowly or not at all on a first attempt from abroad
    (one GitHub run connected in 1s, the next timed out at 25s).
    A transient timeout must not kill the whole run."""
    last = None
    for i in range(attempts):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8", "ignore"), resp.geturl()
        except Exception as e:
            last = e
            if i < attempts - 1:
                time.sleep(5)
    raise last


def fetch_json(url, timeout=30):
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
    # The panel returns a bare JSON array (the live proxy reads it the
    # same way); accept a {data: [...]} wrapper too, just in case.
    cat_list = cats if isinstance(cats, list) else (cats.get("data") or [])
    streams = []
    for cat in cat_list:
        cid = cat.get("category_id")
        if cid is None:
            continue
        data = fetch_json(FTPBD_BASE +
                          "/dvlwebtv.php?action=get_live_streams&category_id=" +
                          str(cid))
        rows = data if isinstance(data, list) else (data.get("data") or [])
        streams.extend(rows)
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
            _text, final_url = fetch_text(api, timeout=20, attempts=2)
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




def main() -> int:
    path = sys.argv[1] if len(sys.argv) > 1 else "data/channels.json"
    with open(path, encoding="utf-8") as f:
        doc = json.load(f)
    channels = doc["channels"] if isinstance(doc, dict) else doc
    try:
        changed = refresh_ftpbd_links(channels)
    except Exception as e:
        print(f"ABORT: FTPBD panel unavailable — nothing written. ({e})")
        return 1
    if changed:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(doc, f, indent=2, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
