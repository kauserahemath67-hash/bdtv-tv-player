#!/usr/bin/env python3
"""Refresh session tokens for panel 103.151.60.162:2122 links in channels.json.

Fetches a fresh session token from the panel's public list endpoint and
rewrites the token= parameter of every panel URL (url + backup_url).
If the panel is unreachable or returns no token, the file is left
untouched and the script exits non-zero.
"""
import json
import re
import sys
import urllib.request

PANEL = "103.151.60.162:2122"
LIST_URL = "http://" + PANEL + "/watch/list"
TOKEN_RE = re.compile(r"token=[^&\"'\s]+")


def fetch_token():
    req = urllib.request.Request(LIST_URL, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    token = data.get("token")
    if not token or not isinstance(token, str):
        raise RuntimeError("panel list response has no token")
    return token


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else "data/channels.json"
    token = fetch_token()
    with open(path, encoding="utf-8") as f:
        doc = json.load(f)
    channels = doc["channels"] if isinstance(doc, dict) else doc
    updated = 0
    for ch in channels:
        for field in ("url", "backup_url"):
            val = ch.get(field)
            if val and PANEL in val and "token=" in val:
                new_val, n = TOKEN_RE.subn("token=" + token, val)
                if n and new_val != val:
                    ch[field] = new_val
                    updated += n
    if updated:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(doc, f, indent=2, ensure_ascii=False)
    print("panel2122: updated %d URL(s) with fresh token" % updated)
    return 0


if __name__ == "__main__":
    sys.exit(main())
