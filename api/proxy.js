const url = require('url');
const db = require('./_db');

function isPrivateHost(hostname) {
  if (!hostname) return true;
  const host = hostname.toLowerCase().trim();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0' || host === 'metadata.google.internal') return true;
  if (/^169\.254\./.test(host)) return true;
  if (/^10\./.test(host)) return true;
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  return false;
}

/**
 * Rewrites an HLS manifest so that all relative and absolute URIs
 * are routed back through this proxy endpoint with channel id.
 */
function rewritePlaylist(manifestText, baseUrl, channelId) {
  function makeProxyUrl(rawUri) {
    if (!rawUri) return rawUri;
    try {
      let resolved = new URL(rawUri, baseUrl).href;
      // Panel URLs: drop the session params before wrapping. The proxy
      // substitutes its own session at fetch time, so the wrapped URL
      // stays identical for every viewer and the CDN can cache segments.
      if (resolved.includes(PANEL_HOST)) {
        const u = new URL(resolved);
        u.searchParams.delete('device');
        u.searchParams.delete('token');
        resolved = u.href;
      }
      return `/api/proxy?ch=${encodeURIComponent(channelId)}&u=${encodeURIComponent(resolved)}`;
    } catch (e) {
      return rawUri;
    }
  }

  const lines = manifestText.split(/\r?\n/);
  const rewrittenLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;

    // Line is an HLS tag
    if (trimmed.startsWith('#')) {
      // Check for URI="..." attribute inside tags (EXT-X-KEY, EXT-X-MAP, EXT-X-MEDIA, etc.)
      if (trimmed.includes('URI=')) {
        return line.replace(/URI="([^"]+)"/g, (match, uri) => {
          return `URI="${makeProxyUrl(uri)}"`;
        }).replace(/URI=([^",\s]+)/g, (match, uri) => {
          return `URI="${makeProxyUrl(uri)}"`;
        });
      }
      return line;
    }

    // Line is a URI (variant stream or segment)
    return makeProxyUrl(trimmed);
  });

  return rewrittenLines.join('\n');
}

/**
 * Fetch helper following HTTP redirects up to maxRedirects while preserving headers
 */
async function fetchWithRedirects(targetUrl, headers, maxRedirects = 5) {
  let currentUrl = targetUrl;
  let redirects = 0;

  while (redirects <= maxRedirects) {
    const res = await fetch(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(15000)
    });

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      if (!location) {
        return { res, finalUrl: currentUrl };
      }
      currentUrl = new URL(location, currentUrl).href;
      redirects++;
      continue;
    }

    return { res, finalUrl: currentUrl };
  }

  throw new Error('Too many redirects');
}


// ── Panel 2122 (EasyISP24) session handling ─────────────────────────────
// This panel's session token only works for the network/session that
// minted it, and a freshly minted token can take a few seconds to become
// active. So the proxy keeps its OWN session (own device id + token),
// mints it from this server, substitutes it into every panel URL, and
// retries patiently on 403.
const PANEL_HOST = '103.151.60.162:2122';
const PANEL_DEVICE = 'web-bdtvproxy';
const PANEL_TOKEN_TTL_MS = 120000;
let panelSession = { token: null, fetchedAt: 0 };

async function fetchPanelToken() {
  const res = await fetch('http://' + PANEL_HOST + '/watch/list', {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error('Panel list failed: ' + res.status);
  const data = await res.json();
  if (!data || !data.token) throw new Error('Panel list returned no token');
  panelSession = { token: data.token, fetchedAt: Date.now() };
  return panelSession.token;
}

let panelRefreshInFlight = false;

async function getPanelToken(forceRefresh) {
  if (!forceRefresh && panelSession.token && (Date.now() - panelSession.fetchedAt) < PANEL_TOKEN_TTL_MS) {
    // Refresh in the background once the token is half-used, so the
    // token served to players has been active for a while — a just
    // minted token can take a moment to activate on the panel.
    if ((Date.now() - panelSession.fetchedAt) > PANEL_TOKEN_TTL_MS / 2 && !panelRefreshInFlight) {
      panelRefreshInFlight = true;
      fetchPanelToken().catch(() => {}).finally(() => { panelRefreshInFlight = false; });
    }
    return panelSession.token;
  }
  return fetchPanelToken();
}

function applyPanelSession(rawUrl, token) {
  let out = rawUrl;
  if (/[?&]device=/.test(out)) {
    out = out.replace(/([?&])device=[^&]+/, '$1device=' + PANEL_DEVICE);
  } else {
    out += (out.includes('?') ? '&' : '?') + 'device=' + PANEL_DEVICE;
  }
  if (/[?&]token=/.test(out)) {
    out = out.replace(/([?&])token=[^&]+/, '$1token=' + encodeURIComponent(token));
  } else {
    out += '&token=' + encodeURIComponent(token);
  }
  return out;
}

function panelWait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Panel fallback for matched channels ─────────────────────────────────
// These channels' main links come from other sources, but the same
// channels also exist on the panel. The running link is NOT replaced:
// it stays primary, and the panel version takes over only when the main
// link is dead — either the player asks explicitly (fb=1) after its own
// attempts fail, or a quick health check from this server finds the main
// link dead. BD-only sources (Toffee) cannot be health-checked from
// outside Bangladesh, so for them only the player's fb=1 request (or a
// later DB refresh) switches over.
const PANEL_FALLBACK = {
  'ch-1794166482825-62': 'bz7z',   // Al Jazeera        (panel: Al Jazeera)
  'ch-1794166482825-265': 'bzmd',  // CNN               (panel: CNN)
  'ch-1794166482825-69': 'bmm9',   // bein xtra         (panel: bein xtra)
  'ch-1794166482825-307': 'bjc1'   // Animal Planet HD  (panel: Animal Planet)
};
const healthCache = new Map(); // channelId -> { alive, at }

async function checkSourceAlive(urlStr, headers) {
  try {
    const { res } = await fetchWithRedirects(urlStr, headers, 3);
    if (!res.ok) {
      try { await res.body.cancel(); } catch (e) {}
      return false;
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('mpegurl')) {
      const text = await res.text();
      return text.trimStart().startsWith('#EXTM3U');
    }
    try { await res.body.cancel(); } catch (e) {}
    return true;
  } catch (e) {
    return false;
  }
}

// Fetch a panel URL with the proxy's own session. On 403: wait and retry
// the same token (it may still be activating), then re-mint and retry.
async function fetchPanelWithRetry(rawUrl, headers) {
  let token = await getPanelToken(false);
  let url = applyPanelSession(rawUrl, token);
  let fetched = await fetchWithRedirects(url, headers, 5);
  // A freshly minted token can take a moment to activate on the panel;
  // poll at short intervals instead of sleeping for seconds.
  let deadline = Date.now() + 3000;
  while (fetched.res.status === 403 && Date.now() < deadline) {
    await panelWait(400);
    fetched = await fetchWithRedirects(url, headers, 5);
  }
  if (fetched.res.status !== 403) return fetched;
  token = await getPanelToken(true);
  url = applyPanelSession(rawUrl, token);
  deadline = Date.now() + 2000;
  fetched = await fetchWithRedirects(url, headers, 5);
  while (fetched.res.status === 403 && Date.now() < deadline) {
    await panelWait(400);
    fetched = await fetchWithRedirects(url, headers, 5);
  }
  return fetched;
}

// ── FTPBD panel resolution ──────────────────────────────────────────────
// The FTPBD links stored in the DB carry the panel's password path
// (…/live/FTPBD-LIVETV/FTPBD-2026/<id>.m3u8), which dies every time the
// panel rotates it (the current one is FTPBD-2027-x). So for FTPBD
// channels this proxy resolves the CURRENT link from the panel itself at
// play time: the panel's stream list gives the stream id for the channel
// name (the DB link's id is the fallback — ids are stable, and one DB id
// had already drifted to a different channel), and the panel's own
// action=stream endpoint redirects to today's real playlist URL. The DB
// link itself is never modified.
const FTPBD_HOST = 'live.ftpbdlive.com:8080';
const FTPBD_BASE = 'http://' + FTPBD_HOST;
let ftpbdListCache = { at: 0, names: [] };
const ftpbdResolveCache = new Map(); // channelId -> { url, at }

function ftpbdTokens(name, loose) {
  let t = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(Boolean);
  t = t.filter((x) => !['hd', 'sd', 'fhd', 'uhd', '4k'].includes(x));
  if (loose) t = t.filter((x) => !['ten', 'national'].includes(x));
  return t.join(' ');
}

async function fetchFtpbdStreams(headers) {
  if (ftpbdListCache.names.length && (Date.now() - ftpbdListCache.at) < 5 * 60 * 1000) {
    return ftpbdListCache;
  }
  const catsRes = await fetch(FTPBD_BASE + '/dvlwebtv.php?action=get_live_categories', {
    headers, signal: AbortSignal.timeout(10000)
  });
  if (!catsRes.ok) throw new Error('FTPBD categories failed: ' + catsRes.status);
  const cats = await catsRes.json();
  const names = [];
  for (const cat of cats) {
    try {
      const r = await fetch(FTPBD_BASE + '/dvlwebtv.php?action=get_live_streams&category_id=' + encodeURIComponent(cat.category_id), {
        headers, signal: AbortSignal.timeout(10000)
      });
      if (!r.ok) continue;
      const arr = await r.json();
      for (const s of arr) {
        names.push({ id: Number(s.stream_id), key: ftpbdTokens(s.name, false), looseKey: ftpbdTokens(s.name, true) });
      }
    } catch (e) { /* one bad category must not sink the whole list */ }
  }
  if (!names.length) throw new Error('FTPBD stream list empty');
  ftpbdListCache = { at: Date.now(), names };
  return ftpbdListCache;
}

function matchFtpbdStreamId(list, channelName, dbId) {
  const key = ftpbdTokens(channelName, false);
  const looseKey = ftpbdTokens(channelName, true);
  let hit = list.names.filter((n) => n.key === key);
  if (hit.length === 1) return hit[0].id;
  hit = list.names.filter((n) => n.looseKey === looseKey);
  if (hit.length === 1) return hit[0].id;
  const ct = new Set(key.split(' ').filter(Boolean));
  let best = null;
  let bestDiff = 99;
  for (const n of list.names) {
    const pt = new Set(n.key.split(' ').filter(Boolean));
    const subset = [...ct].every((x) => pt.has(x)) || [...pt].every((x) => ct.has(x));
    if (!subset) continue;
    const diff = Math.abs(pt.size - ct.size);
    if (diff < bestDiff) { bestDiff = diff; best = n; }
    else if (diff === bestDiff) { best = null; }
  }
  if (best) return best.id;
  return dbId || null;
}

async function resolveFtpbdPlaylistUrl(channel, headers) {
  const cached = ftpbdResolveCache.get(channel.id);
  if (cached && (Date.now() - cached.at) < 60000) return cached.url;
  let raw = String(channel.url || '');
  try {
    const inner = new URL(raw).searchParams.get('u');
    if (inner && inner.includes(FTPBD_HOST)) raw = inner;
  } catch (e) { /* not a wrapped URL */ }
  const m = raw.match(/\/(\d+)\.m3u8/);
  const dbId = m ? Number(m[1]) : null;
  let streamId = dbId;
  try {
    const list = await fetchFtpbdStreams(headers);
    streamId = matchFtpbdStreamId(list, channel.name, dbId) || dbId;
  } catch (e) { /* panel list unreachable — fall back to the DB id */ }
  if (!streamId) return null;
  const actionUrl = FTPBD_BASE + '/dvlwebtv.php?action=stream&type=live&id=' + streamId + '&ext=m3u8';
  const res = await fetch(actionUrl, { headers, redirect: 'manual', signal: AbortSignal.timeout(10000) });
  let finalUrl = actionUrl;
  if ([301, 302, 303, 307, 308].includes(res.status)) {
    const loc = res.headers.get('location');
    if (loc) finalUrl = new URL(loc, actionUrl).href;
    try { await res.body.cancel(); } catch (e) {}
  }
  ftpbdResolveCache.set(channel.id, { url: finalUrl, at: Date.now() });
  return finalUrl;
}


// ── RS Live resolution ────────────────────────────────────────────────
// These channels also exist on RS Live, whose playlists (Toffee, Ayna
// OTT, JagoBD, Tapmad, iptv-org…) auto-update. On the initial request
// the proxy looks the channel up in RS's current playlists and hands
// the player that CURRENT link with a 302 — the video flows directly
// from the source to the viewer, so this costs no video bandwidth, and
// a rotated source link heals itself at the next play. If RS has no
// link at that moment, the request falls through to the DB link.
// RS_RESOLVE maps channel id -> the channel's (cleaned) name on RS.
const RS_CONFIG_URL = 'https://raw.githubusercontent.com/rsbd80/RsLive-Go/main/data/config.json';
const RS_FALLBACK_PLAYLISTS = [
  'https://raw.githubusercontent.com/sm-monirulislam/Tapmad_Auto_Update_Playlist/refs/heads/main/tapmad_sm.m3u',
  'https://raw.githubusercontent.com/sm-monirulislam/Toffee-Auto-Update/refs/heads/main/toffee_playlist.m3u',
  'https://raw.githubusercontent.com/sm-monirulislam/AynaOTT_Auto_Update_Playlist/refs/heads/main/aynaott.m3u',
  'https://raw.githubusercontent.com/sm-monirulislam/jago_bd_auto_update_playlist-/refs/heads/main/jago_bd_main.m3u',
  'https://iptv-org.github.io/iptv/countries/bd.m3u',
  'https://iptv-org.github.io/iptv/countries/in.m3u',
  'https://raw.githubusercontent.com/jannatulbusra000/Sports-Playlist/refs/heads/main/sports.m3u'
];
const RS_RESOLVE = {
  'ch-1794166482825-313': '&tv hd',
  'ch-1794495162971': '9x jalwa',
  'ch-1794166482825-1': 'a sports hd',
  'ch-1794166482825-40': 'atn news',
  'ch-1794166482825-264': 'awsn tv',
  'ch-1794166482825-86': 'alankar tv',
  'ch-1794166482825-32': 'ananda tv',
  'ch-1794166482825-31': 'asian tv',
  'ch-1794166482825-89': 'asianet movies',
  'ch-1794166482825-38': 'atn bangla',
  'ch-1794166482825-44': 'ayna tv',
  'ch-1794166482825-91': 'b4u bhojpuri plus',
  'ch-1794415632665': 'b4u kadak',
  'ch-1794166482825-92': 'b4u movies',
  'ch-1794166482825-68': 'b4u music',
  'ch-1794507563689': 'balle balle hd',
  'ch-1794166482825-269': 'bangla tv',
  'ch-1794166482825-93': 'bhojpuri cinema',
  'ch-1794166482825-26': 'bijoy tv',
  'ch-1794166482825-37': 'boishakhi tv',
  'ch-1794166482825-281': 'cgtn',
  'ch-1794166482825-47': 'channel 9',
  'ch-1794166482825-276': 'channel news asia',
  'ch-1794166482825-267': 'channel s',
  'ch-1794166482825-314': 'channel i',
  'ch-1794166482825-118': 'colors cineplex',
  'ch-1794166482825-278': 'dw',
  'ch-1794507501306': 'dangal 2',
  'ch-1794415515812': 'dangal tv',
  'ch-1794166482825-273': 'desh tv',
  'ch-1794166482825-80': 'discovery',
  'ch-1794166482825-287': 'discovery kids',
  'ch-1794166482825-311': 'discovery turbo',
  'ch-1794166482825-127': 'etv cinema',
  'ch-1794480848276': 'ekhon tv',
  'ch-1794166482825-33': 'ekushey tv',
  'ch-1794166482825-126': 'epic bhojpuri digital',
  'ch-1794166482825-58': 'fox sports 1',
  'ch-1794166482825-280': 'france 24',
  'ch-1794166482825-28': 'g series',
  'ch-1794166482825-266': 'global tv',
  'ch-1794166482825-137': 'goldmines',
  'ch-1794415588924': 'goldmines movies',
  'ch-1794166482825-291': 'hum',
  'ch-1794166482825-292': 'hum masala',
  'ch-1794166482825-293': 'hum sitaray',
  'ch-1794166482825-43': 'independent tv',
  'ch-1794166482825-148': 'indywood tv',
  'ch-1794166482825-312': 'investigation discovery hd',
  'ch-1794166482825-272': 'islamic tv',
  'ch-1794166482825-151': 'kcm india',
  'ch-1794166482825-150': 'kairali we',
  'ch-1794166482825-71': 'khushboo bangla',
  'ch-1794415679660': 'madani channel bangla',
  'ch-1794166482825-157': 'maha movie',
  'ch-1794166482825-158': 'mahua play',
  'ch-1794166482825-159': 'manoranjan grand',
  'ch-1794166482825-160': 'manoranjan movies',
  'ch-1794166482825-11': 'matribhumi tv',
  'ch-1794166482825-42': 'mohona tv',
  'ch-1794166482825-29': 'movie bangla',
  'ch-1794166482825-171': 'movie punjab',
  'ch-1794166482825-67': 'music india',
  'ch-1794166482825-39': 'my tv',
  'ch-1794166482825-182': 'nh bollyflix',
  'ch-1794166482825-183': 'nh tamil gold',
  'ch-1794166482825-55': 'ntv',
  'ch-1794166482825-52': 'news 24 bd',
  'ch-1794166482825-271': 'nexus tv',
  'ch-1794415721404': 'peace tv bangla',
  'ch-1794166482825-194': 'pitaara',
  'ch-1794166482825-195': 'pocket films',
  'ch-1794166482825-197': 'public movies',
  'ch-1794166482825-198': 'punjabi shorts',
  'ch-1794166482825-34': 'rtv',
  'ch-1794166482825-268': 'rajdhani tv',
  'ch-1794166482825-279': 'russia today',
  'ch-1794743491015': 'sa tv',
  'ch-1794166482825-18': 'sananda tv',
  'ch-1794166482825-24': 'sangeet bangla',
  'ch-1794166482825-284': 'saudi quran',
  'ch-1794166482825-283': 'saudi sunnah',
  'ch-1794166482825-224': 'shemaroo josh',
  'ch-1794166482825-225': 'shubh cinema tv',
  'ch-1794166482825-230': 'sonar bangla',
  'ch-1794166482825-231': 'soneri cinema',
  'ch-1794166482825-308': 'sony bbc earth hd',
  'ch-1794166482825-64': 'sony entertainment television hd',
  'ch-1794166482825-65': 'sony max 2',
  'ch-1794166482825-295': 'sony sab hd',
  'ch-1794166482825-236': 'south station',
  'ch-1794166482825-239': 'star maa movies hd',
  'ch-1794166482825-59': 'star news',
  'ch-1794166482825-240': 'studio one +',
  'ch-1794659697502-0': 't sports',
  'ch-1794166482825-305': 'tlc hd',
  'ch-1794480957543': 'tnt sport 1',
  'ch-1794166482825-277': 'trt world',
  'ch-1794166482825-242': 'thalaa tv',
  'ch-1794166482825-243': 'the movie club',
  'ch-1794166482825-50': 'thikana',
  'ch-1794166482825-260': 'toffee movies',
  'ch-1794166482825-259': 'toffee tv',
  'ch-1794166482825-245': 'tolly tv',
  'ch-1794252486660': 'yrf music',
  'ch-1794166482825-255': 'zb cinema',
  'ch-1794166482825-289': 'zee anmol',
  'ch-1794166482825-302': 'zee cafe',
  'ch-1794166482825-256': 'zee cinema hd',
  'ch-1794166482825-290': 'zing'
};
let rsCache = { at: 0, byName: new Map() };

function rsCleanName(s) {
  let out = String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  let prev = null;
  while (prev !== out) {
    prev = out;
    out = out.replace(/\s*(\([^)]*\)|\[[^\]]*\])\s*$/, '').trim();
  }
  return out;
}

function unwrapRsLink(u) {
  try {
    const inner = new URL(u).searchParams.get('u');
    if (inner && inner.startsWith('http')) return inner;
  } catch (e) { /* not a wrapped link */ }
  return u;
}

const rsCurrentLink = new Map(); // channelId -> { url, at }

async function fetchRsLinks(headers, force) {
  if (!force && rsCache.byName.size && (Date.now() - rsCache.at) < 5 * 60 * 1000) return rsCache.byName;
  let playlists = RS_FALLBACK_PLAYLISTS;
  try {
    const r = await fetch(RS_CONFIG_URL, { headers, signal: AbortSignal.timeout(10000) });
    if (r.ok) {
      const cfg = await r.json();
      if (cfg && Array.isArray(cfg.playlists) && cfg.playlists.length) {
        playlists = cfg.playlists.map((p) => p.url).filter(Boolean);
      }
    }
  } catch (e) { /* keep the fallback playlist list */ }
  const byName = new Map();
  for (const u of playlists) {
    try {
      const r = await fetch(u, { headers, signal: AbortSignal.timeout(10000) });
      if (!r.ok) continue;
      const lines = (await r.text()).split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('#EXTINF:')) continue;
        const nm = lines[i].split(',').pop().trim();
        let link = '';
        for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
          const t = lines[j].trim();
          if (t.startsWith('http')) { link = t; break; }
          if (!t.startsWith('#')) break;
        }
        if (!nm || !link) continue;
        const key = rsCleanName(nm);
        if (!byName.has(key)) byName.set(key, unwrapRsLink(link));
      }
    } catch (e) { /* one bad playlist must not sink the rest */ }
  }
  if (byName.size) rsCache = { at: Date.now(), byName };
  return byName;
}

async function resolveRsLink(channel, headers) {
  const key = RS_RESOLVE[channel.id];
  if (!key) return null;
  const byName = await fetchRsLinks(headers);
  return byName.get(key) || null;
}

// Fetch a candidate link's playlist with a short timeout. Returns
// { text, finalUrl } only for a real HLS playlist.
async function tryFetchPlaylist(link, headers) {
  try {
    const res = await fetch(link, { headers, redirect: 'follow', signal: AbortSignal.timeout(8000) });
    if (!res.ok) { try { await res.body.cancel(); } catch (e) {} return null; }
    const text = await res.text();
    if (!text.trimStart().startsWith('#EXTM3U')) return null;
    return { text, finalUrl: res.url || link };
  } catch (e) {
    return null;
  }
}

// Self-healing playlist supply for RS channels. The player keeps
// refreshing the playlist through this proxy, and every refresh is a
// chance to swap in a fresh RS link BEFORE the viewer ever sees a
// stall: the channel's current link is used while it works; the moment
// its playlist stops loading, RS's playlists are re-read (cache
// bypassed), the channel is re-resolved, and the new link takes over —
// but only once its playlist has been fetched successfully, so a bad
// candidate never replaces a working link. Sources this server cannot
// fetch at all (BD-only CDNs) report redirectOnly and the player is
// handed the current RS link directly, as before.
async function getRsPlaylist(channel, headers) {
  const key = RS_RESOLVE[channel.id];
  if (!key) return null;
  const cur = rsCurrentLink.get(channel.id);
  if (cur && (Date.now() - cur.at) < 10 * 60 * 1000) {
    const got = await tryFetchPlaylist(cur.url, headers);
    if (got) return got;
  }
  let freshLink = null;
  try {
    const byName = await fetchRsLinks(headers, !!cur);
    freshLink = byName.get(key) || null;
  } catch (e) { /* RS unreachable */ }
  if (freshLink) {
    const got = await tryFetchPlaylist(freshLink, headers);
    if (got) {
      rsCurrentLink.set(channel.id, { url: freshLink, at: Date.now() });
      return got;
    }
  }
  if (cur) {
    const got = await tryFetchPlaylist(cur.url, headers);
    if (got) return got;
    return { redirectOnly: freshLink || cur.url };
  }
  if (freshLink) return { redirectOnly: freshLink };
  return null;
}

module.exports = async (req, res) => {
  // Ensure helper methods on response object if not already present
  if (typeof res.status !== 'function') {
    res.status = function(code) { this.statusCode = code; return this; };
  }
  if (typeof res.send !== 'function') {
    res.send = function(content) { this.end(content); };
  }

  // CORS & Methods
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).send('Method Not Allowed');
  }

  // Parse query params (works for Express / Vercel Serverless and pure Node server.js)
  const parsedQuery = (req.query && Object.keys(req.query).length > 0)
    ? req.query
    : (url.parse(req.url, true).query || {});

  const channelId = parsedQuery.ch;
  if (!channelId) {
    return res.status(404).send('Channel not specified');
  }

  // 1. Channel lookup (strictly from own database, never open proxy)
  let channel = null;
  try {
    const channels = await db.getChannels();
    channel = channels.find(c => c.id === channelId || (c.name && c.name.toLowerCase().replace(/\s+/g, '-') === channelId.toLowerCase()));
  } catch (err) {
    return res.status(502).send('Bad Gateway: Database lookup failed');
  }

  if (!channel) {
    return res.status(404).send('Channel not found');
  }

  // 2. Determine target URL
  let targetUrl = channel.url;
  if (parsedQuery.u) {
    const rawTarget = String(parsedQuery.u).trim();
    if (!rawTarget.startsWith('http://') && !rawTarget.startsWith('https://')) {
      return res.status(400).send('Invalid target URL');
    }
    targetUrl = rawTarget;
  }

  // Guard against self-recursion, private network access (SSRF), or invalid protocols
  if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
    return res.status(400).send('Invalid target stream URL');
  }
  try {
    const targetParsed = new URL(targetUrl);
    if (isPrivateHost(targetParsed.hostname)) {
      return res.status(403).send('Forbidden: Access to private networks is restricted');
    }
  } catch (e) {
    return res.status(400).send('Invalid target URL format');
  }

  // Panel 2122 URLs are fetched with this proxy's own session (see above)
  let rawTargetUrl = targetUrl;
  let isPanelUrl = targetUrl.includes(PANEL_HOST);
  let isFtpbdUrl = targetUrl.includes(FTPBD_HOST);

  // 3. Prepare upstream headers
  const upstreamHeaders = {};
  if (channel.proxy_referer) {
    upstreamHeaders['Referer'] = channel.proxy_referer;
  }
  if (channel.proxy_user_agent) {
    upstreamHeaders['User-Agent'] = channel.proxy_user_agent;
  } else {
    upstreamHeaders['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
  }

  // Pass through HTTP Range header if requested
  if (req.headers && req.headers['range']) {
    upstreamHeaders['Range'] = req.headers['range'];
  }

  // Panel fallback (see PANEL_FALLBACK above): only on the initial
  // channel request (no explicit u=), never for segment/variant fetches.
  const fbStreamId = (!parsedQuery.u && req.method === 'GET')
    ? PANEL_FALLBACK[channel.id] : undefined;
  if (fbStreamId && !isPanelUrl) {
    let usePanel = parsedQuery.fb === '1';
    if (!usePanel && !targetUrl.includes('toffeelive.com')) {
      const cached = healthCache.get(channel.id);
      if (cached && (Date.now() - cached.at) < 60000) {
        usePanel = !cached.alive;
      } else {
        const hcHeaders = { ...upstreamHeaders };
        delete hcHeaders['Range'];
        const alive = await checkSourceAlive(targetUrl, hcHeaders);
        healthCache.set(channel.id, { alive, at: Date.now() });
        usePanel = !alive;
      }
    }
    if (usePanel) {
      targetUrl = 'http://' + PANEL_HOST + '/play/' + fbStreamId + '/web.m3u8';
      rawTargetUrl = targetUrl;
      isPanelUrl = true;
    } else if (targetUrl.includes('toffeelive.com')) {
      // BD-only source: this server cannot fetch it (the CDN refuses
      // non-Bangladesh connections), so hand the player the running link
      // directly — it fetches from the viewer's own network, exactly as
      // it did before the proxy was attached to this channel.
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Location', targetUrl);
      return res.status(302).end();
    }
  }

  // FTPBD channels (see the FTPBD block above): on the initial channel
  // request, swap the stale DB link for the panel's current one. Segment
  // requests (u=) already carry the resolved /hls/ URLs and need no work.
  if (isFtpbdUrl && !isPanelUrl && !parsedQuery.u && req.method === 'GET') {
    try {
      const resolved = await resolveFtpbdPlaylistUrl(channel, upstreamHeaders);
      if (resolved) {
        targetUrl = resolved;
        rawTargetUrl = resolved;
      }
    } catch (e) { /* resolution failed — keep the DB link as-is */ }
  }

  // RS-matched channels (see the RS block above): hand the player RS's
  // current link. fb=1 requests skip this — they belong to the panel
  // fallback below.
  if (!parsedQuery.u && !parsedQuery.fb && req.method === 'GET' && !isPanelUrl && !isFtpbdUrl && RS_RESOLVE[channel.id]) {
    try {
      const out = await getRsPlaylist(channel, upstreamHeaders);
      if (out && out.text) {
        const rewritten = rewritePlaylist(out.text, out.finalUrl, channel.id);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        return res.status(200).send(rewritten);
      }
      if (out && out.redirectOnly) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Location', out.redirectOnly);
        return res.status(302).end();
      }
    } catch (e) { /* RS handling failed — fall through to the DB link */ }
  }

  // 4. Fetch upstream with redirects and 15s timeout
  let upstreamRes;
  let finalUrl;
  try {
    const fetched = isPanelUrl
      ? await fetchPanelWithRetry(rawTargetUrl, upstreamHeaders)
      : await fetchWithRedirects(targetUrl, upstreamHeaders, 5);
    upstreamRes = fetched.res;
    finalUrl = fetched.finalUrl;
  } catch (err) {
    return res.status(502).send('Bad Gateway: Upstream fetch failed');
  }

  if (!upstreamRes) {
    return res.status(502).send('Bad Gateway: Upstream response missing');
  }

  try {
    const rawContentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    const isMpegUrl = rawContentType.includes('mpegurl') || rawContentType.includes('x-mpegurl');

    // --- Playlists (.m3u8): buffer to rewrite sub-URLs, then send ---
    if (isMpegUrl) {
      const arrayBuf = await upstreamRes.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      const head = buffer.slice(0, 32).toString('utf8').trimStart();
      if (head.startsWith('#EXTM3U') || isMpegUrl) {
        const playlistText = buffer.toString('utf8');
        const rewritten = rewritePlaylist(playlistText, finalUrl, channel.id);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        return res.status(upstreamRes.status === 200 ? 200 : upstreamRes.status).send(rewritten);
      }
    }

    // --- Peek first 32 bytes to detect #EXTM3U without content-type ---
    // For non-mpegurl content-type, check first chunk for playlist marker.
    // Panel segment files skip the peek entirely so the first byte can
    // flow to the player immediately (faster start, less buffering).
    const { Readable } = require('stream');
    let reader = upstreamRes.body.getReader();
    let firstChunk = null;
    let isPlaylist = false;
    const isSegmentLike = isPanelUrl && /\.(ts|m4s|aac|mp4|m4a|mp3)([?#]|$)/i.test(finalUrl);

    if (!isSegmentLike) {
      const { value: firstValue, done: firstDone } = await reader.read();
      if (!firstDone && firstValue) {
        firstChunk = Buffer.from(firstValue);
        const head = firstChunk.slice(0, 32).toString('utf8').trimStart();
        isPlaylist = head.startsWith('#EXTM3U');
      }
    }

    if (isPlaylist) {
      // Buffer rest and rewrite
      const chunks = [firstChunk];
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }
      const buffer = Buffer.concat(chunks);
      const playlistText = buffer.toString('utf8');
      const rewritten = rewritePlaylist(playlistText, finalUrl, channel.id);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      return res.status(upstreamRes.status === 200 ? 200 : upstreamRes.status).send(rewritten);
    }

    // --- Panel 2122 + FTPBD segments: deliver through this proxy, whole ---
    // The panel rejects segment requests from any network except the one
    // that minted the session token, so a redirect would hand the player
    // a URL it cannot use. For panel URLs only, the bytes come through
    // this proxy; all other sources keep the zero-bandwidth 302 below.
    // The segment is BUFFERED and length-checked before sending: the
    // panel sometimes closes the connection mid-segment, and a truncated
    // segment (fewer bytes than its Content-Length) makes players treat
    // the stream as broken and stop mid-play. On truncation, retry the
    // upstream fetch so the player only ever receives whole segments —
    // or a clean error it can retry, never a corrupt partial segment.
    if (isPanelUrl || isFtpbdUrl) {
      const chunks = [];
      if (firstChunk && firstChunk.length) chunks.push(firstChunk);
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }
      let segBody = Buffer.concat(chunks);
      const expectedLen = parseInt(upstreamRes.headers.get('content-length') || '', 10);
      let attempts = 0;
      while (req.method !== 'HEAD' && Number.isFinite(expectedLen) && segBody.length < expectedLen && attempts < 2) {
        attempts++;
        try {
          const retry = isPanelUrl
            ? await fetchPanelWithRetry(rawTargetUrl, upstreamHeaders)
            : await fetchWithRedirects(rawTargetUrl, upstreamHeaders, 5);
          if (retry && retry.res && retry.res.ok) {
            const retryBuf = Buffer.from(await retry.res.arrayBuffer());
            if (retryBuf.length >= segBody.length) segBody = retryBuf;
          }
        } catch (e) { /* keep the best body obtained so far */ }
      }
      if (req.method !== 'HEAD' && Number.isFinite(expectedLen) && segBody.length < expectedLen) {
        if (!res.headersSent) {
          return res.status(502).send('Bad Gateway: Segment incomplete');
        }
        return res.end();
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (rawContentType) res.setHeader('Content-Type', rawContentType);
      res.setHeader('Content-Length', String(segBody.length));
      const segRange = upstreamRes.headers.get('content-range');
      if (segRange && upstreamRes.status === 206) res.setHeader('Content-Range', segRange);
      res.setHeader('Cache-Control', 'public, max-age=10, s-maxage=10');
      return res.status(upstreamRes.status).send(segBody);
    }

    // --- Binary segments (.ts, .aac, .mp4, keys) — 302 REDIRECT ---
    // Instead of piping video data through Vercel (which costs bandwidth),
    // redirect the client directly to the upstream source URL.
    // This means ZERO Vercel bandwidth for video segments!
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=10');
    res.setHeader('Location', finalUrl);
    return res.status(302).end();

  } catch (err) {
    if (!res.headersSent) {
      return res.status(502).send('Bad Gateway: Stream processing error');
    }
    res.end();
  }
};

// Run near Bangladesh (Singapore) so panel fetches and segment piping
// do not cross the Pacific twice — faster start, less buffering.
module.exports.config = { regions: ['sin1'] };
