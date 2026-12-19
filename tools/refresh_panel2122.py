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

UPDATE (2026-12-19): after Kauser's big-list import only 66 of the 78
panel streams remained in the DB (12 lost: Al Jazeera, CNN, Cartoon
Network, Zee Cinema HD, Pogo, Eurosport HD, Animal Planet, Discovery
Science, Channel 1, UDP..., Sony Aath, T Sports HD) and the stored
token had expired, so direct play in the app stopped. The bot now also
(a) forces use_proxy=True on every panel-main entry, and (b) re-adds
any panel stream missing from the DB (name clash -> " 2" suffix, e.g.
"T Sports HD 2"; existing entries — including T Sports — are never
modified by the re-add pass), inserted at its category A-Z position.
Existing order/categories are otherwise preserved.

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
    return token, by_id, by_name, streams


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
        fname, params = "web.m3u8", {"device": "web-playlist"}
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


def manage_channel(ch, token, by_id, by_name, taken_ids=None):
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
    if (taken_ids and stream_id in taken_ids
            and not panel_parts(cur)):
        # Another DB entry already carries this panel stream (e.g.
        # charter "Enter 10 Bangla" vs panel entry "Enterr10 Bangla");
        # converting this one too would duplicate the stream.
        return "skipped (panel stream already in DB under another entry)", False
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
    if panel_parts(ch.get("url") or "") and ch.get("use_proxy") is not True:
        ch["use_proxy"] = True
        changed = True
        notes.append("use_proxy on")
    return (("UPDATED: " if changed else "ok: ") +
            (", ".join(notes) if notes else "already fresh") +
            drift_note), changed


def main() -> int:
    path = sys.argv[1] if len(sys.argv) > 1 else "data/channels.json"
    try:
        token, by_id, by_name, streams = fetch_panel()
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

    taken_ids = set()
    for c in channels:
        p = panel_parts((c.get("url") or "").strip())
        if p:
            taken_ids.add(p[0])
    managed_changed = 0
    for name in managed_names:
        ch = by_db_name.get(name)
        if not ch:
            print(f"- {name}: NOT IN DB")
            continue
        result, changed = manage_channel(ch, token, by_id, by_name,
                                         taken_ids)
        print(f"- {name}: {result}")
        if changed:
            managed_changed += 1
    print(f"managed channels updated: {managed_changed}")

    # Pass 3 (2026-12-19): re-add panel streams missing from the DB.
    # Existing entries are never modified here; a name clash gets a
    # " 2" suffix (so panel T Sports HD returns as "T Sports HD 2"
    # without touching the existing T Sports entries).
    CAT = {"Sports": "Sports", "Bangla": "Bangla", "News": "News",
           "Movies": "Movies", "Kids": "Kids",
           "Documentary": "Documentary", "Music": "Music",
           "Indian": "Hindi", "Pakistani": "Urdu",
           "Others": "Entertainment"}
    present_ids = set()
    for ch in channels:
        p = panel_parts((ch.get("url") or "").strip())
        if p:
            present_ids.add(p[0])
    names = {(c.get("name") or "").lower().strip() for c in channels}
    added = 0
    for s in streams:
        sid = str(s.get("id") or "")
        if not sid or sid in present_ids:
            continue
        name = (s.get("name") or sid).strip()
        if name.lower() in names:
            name = name + " 2"
        cat = CAT.get(s.get("group"), "Entertainment")
        for c in channels:
            if (c.get("name") or "").lower().strip() == \
                    (s.get("name") or "").lower().strip():
                cat = c.get("category") or cat
                break
        logo = s.get("logo") or ""
        if logo.startswith("/"):
            logo = "http://" + PANEL_HOST + logo
        entry = {"name": name, "logo": logo, "category": cat,
                 "url": build_url("", sid, token), "status": "ONLINE",
                 "is_pinned": False, "id": "panel-" + sid, "order": 0,
                 "use_proxy": True, "manual_override": False,
                 "backup_url": None, "headers": {}}
        idx = len(channels)
        for i, c in enumerate(channels):
            if c.get("is_pinned"):
                continue
            if c.get("category") == cat and \
                    (c.get("name") or "").lower() > name.lower():
                idx = i
                break
        else:
            last = [i for i, c in enumerate(channels)
                    if c.get("category") == cat]
            idx = (last[-1] + 1) if last else len(channels)
        channels.insert(idx, entry)
        names.add(name.lower())
        present_ids.add(sid)
        added += 1
        print(f"+ {name}: re-added missing panel stream {sid} ({cat})")
    if added:
        for i, c in enumerate(channels, 1):
            c["order"] = i
    print(f"missing panel streams re-added: {added}")

    if refreshed or managed_changed or added:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(doc, f, indent=2, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
