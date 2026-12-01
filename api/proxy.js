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
  // Keep re-minting a FRESH panel session and retrying for up to ~24 s:
  // when the panel rotates/kills a session, a new token (a new link) is
  // the fix, and the panel can take longer than a few seconds to settle.
  // The player must not be handed a dead 403 while a fresh link would
  // have worked moments later.
  const overallDeadline = Date.now() + 24000;
  let token = await getPanelToken(false);
  let fetched = null;
  while (true) {
    const url = applyPanelSession(rawUrl, token);
    fetched = await fetchWithRedirects(url, headers, 5);
    // A freshly minted token can take a moment to activate on the panel;
    // poll at short intervals instead of sleeping for seconds.
    const pollDeadline = Math.min(Date.now() + 3000, overallDeadline);
    while (fetched.res.status === 403 && Date.now() < pollDeadline) {
      await panelWait(400);
      fetched = await fetchWithRedirects(url, headers, 5);
    }
    if (fetched.res.status !== 403) return fetched;
    if (Date.now() >= overallDeadline) return fetched;
    token = await getPanelToken(true);
  }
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


// ── RS channels are NOT proxied (Kauser, 2026-12-01) ─────────────
// RS-matched channels play straight from their DB links; the
// "RS Live — Link Update" Action keeps those links fresh. The old
// play-time RS resolution was removed — it put every RS viewer on
// this function and the panel channels starved.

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
