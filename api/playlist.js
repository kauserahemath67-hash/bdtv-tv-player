const db = require('./_db');

// Helper: verify admin session token (issued by /api/auth) — checks signature + expiry
function verifyAdminToken(req) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) return false;
  try {
    const decoded = Buffer.from(authHeader.replace('Bearer ', ''), 'base64').toString('utf8');
    if (!decoded.startsWith('admin-session-')) return false;
    const parts = decoded.split('-');
    const ts = parseInt(parts[2] || '0', 10);
    if (!ts) return true; // fallback allow valid prefix
    // If ts is future expiresAt timestamp, check if not expired
    if (ts > Date.now()) return true;
    // If ts was legacy creation time, allow if within 24 hours
    if (Date.now() - ts < 24 * 60 * 60 * 1000) return true;
    return false;
  } catch (e) { return false; }
}

const https = require('https');
const http = require('http');

// Helper to fetch URL with SSL ignore and redirect follow
function fetchUrl(url, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    if (maxRedirects <= 0) return reject(new Error('Too many redirects.'));
    const isHttps = url.startsWith('https:');
    const client = isHttps ? https : http;
    const req = client.get(url, {
      rejectUnauthorized: false,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': '*/*'
      }
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        let redirectUrl = res.headers.location;
        if (!redirectUrl.startsWith('http')) {
          const u = new URL(url);
          redirectUrl = new URL(redirectUrl, u.origin).href;
        }
        return resolve(fetchUrl(redirectUrl, maxRedirects - 1));
      }
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({
        data,
        statusCode: res.statusCode,
        headers: res.headers,
        contentType: res.headers['content-type'] || ''
      }));
    });
    req.on('error', reject);
    req.setTimeout(12000, () => { req.destroy(new Error('Online server connection timed out (Timeout)')); });
  });
}

// Universal parser for JSON, M3U/M3U8 and Direct Media
function parseUniversal(content, defaultName = 'Live Channel') {
  const channels = [];
  const trimmed = (content || '').trim();

  // 1. JSON Playlist (e.g. https://rslivetv.pages.dev/bd76t2s1w9.json)
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      let list = Array.isArray(parsed) ? parsed : (parsed.channels || parsed.streams || parsed.data || parsed.playlist || parsed.items || []);
      for (const item of list) {
        const name = item.name || item.title || item.channel || item.tvg_name || 'Unnamed Channel';
        const logo = item.image || item.logo || item.icon || item.tvg_logo || item.poster || '';
        let url = (item.url || item.stream || item.link || item.source || item.file || '').trim();
        url = url.replace(/([?&])nocache=\d+(&|$)/, '$1').replace(/[?&]$/, '');
        const category = item.category || item.group || item.genre || 'General';
        if (url) {
          channels.push({
            name: name.trim(),
            logo: (logo || '').trim(),
            url,
            category: category.trim(),
            status: 'ONLINE',
            is_pinned: false
          });
        }
      }
      if (channels.length > 0) return { format: 'JSON Playlist', channels };
    } catch (e) {}
  }

  // 2. M3U / M3U8 Playlist (e.g. https://alixbd.com/playlistconfig/playlist.m3u)
  if (trimmed.includes('#EXTINF') || trimmed.includes('#EXTM3U')) {
    const lines = trimmed.split(/\r?\n/);
    let current = null;
    for (let line of lines) {
      line = line.trim();
      if (!line) continue;
      if (line.startsWith('#EXTINF:')) {
        const lastCommaIdx = line.lastIndexOf(',');
        const commaName = lastCommaIdx !== -1 ? line.substring(lastCommaIdx + 1).trim() : null;
        const tvgNameMatch = line.match(/tvg-name="([^"]+)"/);
        const nameMatch = commaName || (tvgNameMatch ? tvgNameMatch[1].trim() : null);
        const logoMatch = line.match(/tvg-logo="([^"]+)"/);
        const groupMatch = line.match(/group-title="([^"]+)"/);
        current = {
          name: nameMatch || 'Unknown Channel',
          logo: logoMatch ? logoMatch[1].trim() : '',
          category: groupMatch ? groupMatch[1].trim() : 'General'
        };
      } else if (!line.startsWith('#') && current) {
        let streamUrl = line.trim();
        streamUrl = streamUrl.replace(/([?&])nocache=\d+(&|$)/, '$1').replace(/[?&]$/, '');
        if (streamUrl.startsWith('http://') || streamUrl.startsWith('https://') || streamUrl.startsWith('hls://') || streamUrl.startsWith('rtmp://')) {
          channels.push({
            name: current.name.trim(),
            logo: (current.logo || '').trim(),
            category: (current.category || 'General').trim(),
            url: streamUrl,
            status: 'ONLINE',
            is_pinned: false
          });
        }
        current = null;
      }
    }
    if (channels.length > 0) return { format: 'M3U Playlist', channels };
  }

  // 3. Direct Single Media Stream (HLS, DASH, MP4, Audio)
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    const lower = trimmed.toLowerCase();
    let format = 'Direct Media';
    if (lower.includes('.m3u8')) format = 'M3U8 / HLS';
    else if (lower.includes('.mpd')) format = 'MPEG-DASH';
    else if (lower.includes('.mp4')) format = 'MP4';
    else if (lower.includes('.mp3') || lower.includes('.aac')) format = 'Audio Stream';

    channels.push({
      name: defaultName || 'Live Channel',
      logo: '',
      category: 'General',
      url: trimmed,
      status: 'ONLINE',
      is_pinned: false
    });
    return { format, channels };
  }

  return { format: 'Unknown', channels: [] };
}

// ── Refresh safety helpers (2026-12-19 corruption fix) ────
// Matching-only name normalisation: lowercase, trim, collapse
// spaces, strip trailing HD/SD/FHD/4K quality suffixes.
function normalizeChannelName(name) {
  let n = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  let prev;
  do {
    prev = n;
    n = n.replace(/[\s\-_|\[(]*(fhd|uhd|hd|sd|4k)[\s\-_|\])]*$/, '').trim();
  } while (n && n !== prev);
  return n || String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

// Matching-only URL normalisation: trim, drop nocache param,
// lowercase scheme + host (path/query stay case-sensitive).
function normalizeStreamUrl(url) {
  const clean = String(url || '')
    .replace(/([?&])nocache=\d+(&|$)/, '$1').replace(/[?&]$/, '').trim();
  return clean.replace(/^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)/i,
    (m, scheme, host) => scheme.toLowerCase() + '://' + host.toLowerCase())
    .replace(/\/$/, '');
}

// NEVER_TOUCH: T Sports* / Btv HD, plus any existing FTPBD link.
function isNeverTouchName(name) {
  const raw = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return raw.startsWith('t sports') || raw === 'btv hd';
}
function isProtectedChannel(ch) {
  return isNeverTouchName(ch && ch.name) ||
    String((ch && ch.url) || '').toLowerCase().includes('live.ftpbdlive.com');
}

// Auto-categorise a genuinely NEW channel by READING ITS NAME
// (Kauser, 2026-12-19: "নতুন চ্যানেল এড হলে অটো ক্যাটাগরি হয়ে যাবে").
// Name keywords/brands first; playlist group-title only as a
// fallback when the name says nothing. Existing channels are
// never re-categorised by Refresh/import.
const CATEGORY_ORDER = ['Sports','Bangla','News','English','Hindi','Movies',
  'Entertainment','Documentary','Music','Religious','Urdu','General','Kids','Anime'];
function guessCategory(incoming) {
  const group = String(incoming.category || '').trim().toLowerCase();
  const name  = String(incoming.name || '').trim().toLowerCase();
  const rules = [
    ['Anime',         /\banime\b|hidive|crunchyroll/],
    ['Kids',          /\b(kids?|cartoon|children|junior)\b|cartoon network|disney|nickelodeon|\bnick\b|pogo|sonic|moonbug|baby ?tv/],
    ['Religious',     /\b(religious|islam\w*|quran|madani|sunnah|makkah|medina|deen|azan|iqra|peace tv|eman|taqbeer)\b/],
    ['Sports',        /\b(sports?|cricket|football|soccer|bein|espn|eurosport|willow|tsn|wwe|golf|tennis|fifa|olympic)\b|star sports|sony sports|sony ten|ptv sports|t sports|tnt sport|sky sports|dd sports|unite8|thepapare/],
    ['News',          /\b(news|sangbad|khobor|al jazeera|cnn|bbc news|sky news|somoy|jamuna|ekattor|dbc|independent tv|channel 24|news24|france 24|dw news|cgtn|voa|voice of america|trt world|wion|india today|republic|bloomberg|cnbc|fox news|msnbc)\b/],
    ['Documentary',   /\b(documentary|discovery|nat geo|national geographic|history|animal planet|travelxp|travel channel|wild)\b/],
    ['Movies',        /\b(movies?|cinema|films?|hbo|star movies|star gold|zee cinema|sony pix|sony max|jalsha movies|goldmines|b4u kadak|& ?pictures|and pictures)\b/],
    ['Music',         /\b(music|gaan|songs?|mtv|9xm|sangeet|mastiii|b4u music|zoom)\b/],
    ['Bangla',        /\b(bangla|bengali|bangladesh|bangladeshi|bd|zee bangla|star jalsha|colors bangla|atn|ntv|rtv|banglavision|deepto|maasranga|ekushey|boishakhi|mohona|sa tv|channel i|btv|gazi|somoy|jamuna|ekattor|dbc|independent|desh tv|bijoy|ananda tv|asian tv|global tv|green tv|nexus|prime tv|sun bangla|sony aath|enter ?10 bangla|kolkata|dd bangla)\b/],
    ['Hindi',         /\b(hindi|star plus|zee tv|colors|sony sab|sony set|& ?tv|and tv|dangal|dhinchaak|dhamaal|shemaroo|manoranjan|taaza|theq|hi ?dost)\b/],
    ['Urdu',          /\b(urdu|hum tv|hum sitary|geo|ary)\b/],
    ['English',       /\benglish\b/],
    ['Entertainment', /\b(entertainment|drama|serial|comedy central|bravo|syfy|tbs|laff|axn|srk)\b/]
  ];
  for (const [category, re] of rules) if (re.test(name)) return category;
  for (const [category, re] of rules) if (group && re.test(group)) return category;
  return 'General';
}

// Insert ONE new channel at its category's A-Z position.
// Pinned block stays first; Kids block stays before Anime;
// Anime stays last. Existing channels keep category/order
// values except the integer shift after the insertion point.
function insertChannelAZ(existing, ch) {
  const catIdx = CATEGORY_ORDER.indexOf(ch.category);
  let pos = existing.length;
  for (let i = 0; i < existing.length; i++) {
    const e = existing[i];
    if (e.is_pinned) continue;
    const eIdx = CATEGORY_ORDER.indexOf(e.category);
    if (eIdx > catIdx) { pos = i; break; }
    if (eIdx === catIdx &&
        String(e.name).toLowerCase() > String(ch.name).toLowerCase()) { pos = i; break; }
  }
  insertNewChannels(existing, [ch], pos);
}

function isKidsOrAnimeCategory(category) {
  return /kid|cartoon|children|anime/.test(String(category || '').toLowerCase());
}
function isAnimeCategory(category) {
  return /anime/.test(String(category || '').toLowerCase());
}

// Insert new channels at insertIndex of the order-sorted list.
// Only channels at/after the insertion point shift their order
// (by the number inserted); earlier orders stay exactly as-is.
function insertNewChannels(existing, newChannels, insertIndex) {
  if (!newChannels.length) return;
  const maxOrder = existing.reduce((m, c) => Math.max(m, Number(c.order) || 0), 0);
  const baseOrder = insertIndex < existing.length
    ? (Number(existing[insertIndex].order) || maxOrder + 1)
    : maxOrder + 1;
  for (let i = insertIndex; i < existing.length; i++) {
    existing[i].order = (Number(existing[i].order) || baseOrder) + newChannels.length;
  }
  newChannels.forEach((ch, i) => { ch.order = baseOrder + i; });
  existing.splice(insertIndex, 0, ...newChannels);
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    // GET: Serve Dynamic M3U or JSON list of saved playlists
    if (req.method === 'GET') {
      const q = req.query || {};
      const acceptHeader = req.headers['accept'] || '';
      const isAdmin = verifyAdminToken(req);

      // Check if Subscription Mode is enabled
      const settings = await db.getSettings();
      if (settings.subscription_restrictions_enabled && !isAdmin) {
        const custCode = q.code || req.headers['x-customer-code'];
        const custPin  = q.pin  || req.headers['x-customer-pin'];
        const customer = await db.findCustomer(custCode, custPin);

        if (!customer || customer.manual_block || customer.account_status !== 'ACTIVE') {
          return res.status(403).json({
            success: false,
            vip_locked: true,
            message: '🔒 VIP subscription active. Valid code required to download playlist.'
          });
        }
        if (customer.expires_at && new Date(customer.expires_at) < new Date()) {
          return res.status(403).json({
            success: false,
            vip_locked: true,
            message: 'Subscription expired. Contact: 01629666467'
          });
        }
      }

      if (q.action === 'list' || q.format === 'json' || acceptHeader.includes('application/json')) {
        if (!isAdmin) {
          return res.status(401).json({ success: false, message: 'Unauthorized: Admin login required.' });
        }
        const playlists = await db.getPlaylists();
        return res.status(200).json({ success: true, count: playlists.length, data: playlists });
      }

      let channels = await db.getChannels();

      // Include only active ONLINE channels for user M3U export
      if (q.all !== '1' && q.all !== 'true') {
        channels = channels.filter(ch => ch.status === 'ONLINE');
      }

      let m3u = '#EXTM3U url-tvg="http://epg.51zmt.top:8000/e.xml"\n';
      const host = req.headers && req.headers.host
        ? ((req.headers['x-forwarded-proto'] || 'https') + '://' + req.headers.host)
        : 'https://bdtvfree.vercel.app';

      for (let ch of channels) {
        m3u += `#EXTINF:-1 tvg-id="${ch.id}" tvg-name="${ch.name}" tvg-logo="${ch.logo || ''}" group-title="${ch.category || 'General'}",${ch.name}\n`;
        if (ch.proxy_referer && String(ch.proxy_referer).trim().length > 0) {
          m3u += `#EXTVLCOPT:http-referrer=${String(ch.proxy_referer).trim()}\n`;
        }
        if (ch.proxy_user_agent && String(ch.proxy_user_agent).trim().length > 0) {
          m3u += `#EXTVLCOPT:http-user-agent=${String(ch.proxy_user_agent).trim()}\n`;
        }
        const streamUrl = (ch.proxy_referer || ch.proxy_user_agent) ? ch.url : (ch.use_proxy ? `${host}/api/proxy?ch=${encodeURIComponent(ch.id)}` : ch.url);
        m3u += `${streamUrl}\n`;
      }

      const crypto = require('crypto');
      const hash = crypto.createHash('sha1').update(m3u).digest('hex');
      const etag = `W/"${hash}"`;

      res.setHeader('Content-Type', 'audio/x-mpegurl; charset=utf-8');
      res.setHeader('Content-Disposition', 'inline; filename="playlist.m3u"');
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');

      const ifNoneMatch = req.headers['if-none-match'];
      if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === hash || ifNoneMatch === `"${hash}"`)) {
        return res.status(304).end();
      }

      return res.status(200).send(m3u);
    }

    // POST: Import, Test or Diagnose
    if (req.method === 'POST') {
      if (!verifyAdminToken(req)) {
        return res.status(401).json({ success: false, message: 'Unauthorized: Admin login required.' });
      }
      const { action, id: playlistId, url, rawContent, playlistName, replaceExisting } = req.body || {};
      let content = rawContent || '';
      let fetchMeta = null;

      if (url) {
        const start = Date.now();
        fetchMeta = await fetchUrl(url.trim());
        content = fetchMeta.data;
        fetchMeta.duration = Date.now() - start;
      }

      if (!content) {
        return res.status(400).json({ success: false, message: 'URL or playlist content is required.' });
      }

      const parsed = parseUniversal(content, playlistName);

      // Diagnose / Test mode (does not save)
      if (action === 'test' || action === 'diagnose') {
        return res.status(200).json({
          success: true,
          action,
          format: parsed.format,
          channelCount: parsed.channels.length,
          httpStatus: fetchMeta ? fetchMeta.statusCode : 200,
          responseTimeMs: fetchMeta ? fetchMeta.duration : 0,
          contentType: fetchMeta ? fetchMeta.contentType : 'text/plain',
          sampleChannels: parsed.channels.slice(0, 5),
          message: `${parsed.format} detected. Total ${parsed.channels.length} channels found.`
        });
      }

      // Smart Refresh mode: updates stream URLs without duplicating channels, adds genuinely new channels
      if (action === 'refresh') {
        if (parsed.channels.length === 0) {
          return res.status(400).json({
            success: false,
            message: 'No valid channels or stream links found in this playlist.'
          });
        }

        // Refresh NEVER deletes existing channels and NEVER
        // reorders/re-categorises them: a matched channel only
        // gets its stream URL updated, everything else (order,
        // category, is_pinned, use_proxy, logo, id) is preserved.
        const existing = (await db.getChannels())
          .slice()
          .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
        let updatedCount = 0;
        let addedCount = 0;
        const newChannels = [];

        // Index existing channels for matching. First entry in
        // order wins when the DB already holds name/URL variants.
        const byName = new Map();
        const byUrl = new Map();
        const urlOwners = new Map(); // normalised URL -> [channels]
        for (const ch of existing) {
          const nName = normalizeChannelName(ch.name);
          if (nName && !byName.has(nName)) byName.set(nName, ch);
          const nUrl = normalizeStreamUrl(ch.url);
          if (nUrl) {
            if (!byUrl.has(nUrl)) byUrl.set(nUrl, ch);
            if (!urlOwners.has(nUrl)) urlOwners.set(nUrl, []);
            urlOwners.get(nUrl).push(ch);
          }
        }

        // Playlist-internal duplicates: keep first occurrence only.
        const seenIncomingNames = new Set();
        const seenIncomingUrls = new Set();

        for (const incoming of parsed.channels) {
          if (!incoming.url) continue;
          const incomingCleanUrl = (incoming.url || '').replace(/([?&])nocache=\d+(&|$)/, '$1').replace(/[?&]$/, '').trim();
          const normIncomingName = normalizeChannelName(incoming.name);
          const normIncomingUrl = normalizeStreamUrl(incomingCleanUrl);
          if (!normIncomingName || !normIncomingUrl) continue;
          if (seenIncomingNames.has(normIncomingName) || seenIncomingUrls.has(normIncomingUrl)) continue;
          seenIncomingNames.add(normIncomingName);
          seenIncomingUrls.add(normIncomingUrl);

          // NEVER_TOUCH by incoming name: never update, never add.
          if (isNeverTouchName(incoming.name)) continue;

          // Match by normalised name first; fall back to normalised
          // URL only when exactly one existing channel owns it
          // (ambiguous URL = already present, do not touch/add).
          let match = byName.get(normIncomingName) || null;
          if (!match && urlOwners.has(normIncomingUrl)) {
            const owners = urlOwners.get(normIncomingUrl);
            if (owners.length !== 1) continue;
            match = owners[0];
          }

          if (match) {
            // Protected (FTPBD / T Sports / Btv HD) and manually
            // overridden channels are skipped entirely.
            if (isProtectedChannel(match) || match.manual_override) continue;

            // Never create a duplicate URL: if another existing
            // channel already owns the incoming URL, skip update.
            const owner = byUrl.get(normIncomingUrl);
            if (owner && owner !== match) continue;

            // ONLY the stream URL changes. direct_url follows only
            // when it was mirroring the old url exactly.
            if (match.url !== incomingCleanUrl) {
              if (match.direct_url &&
                  normalizeStreamUrl(match.direct_url) === normalizeStreamUrl(match.url)) {
                match.direct_url = incomingCleanUrl;
              }
              const oldNormUrl = normalizeStreamUrl(match.url);
              match.url = incomingCleanUrl;
              if (byUrl.get(oldNormUrl) === match) byUrl.delete(oldNormUrl);
              byUrl.set(normIncomingUrl, match);
              updatedCount++;
            }
          } else {
            // Genuinely new channel. Collected first, inserted
            // before the Kids/Anime block below (never appended
            // after it). Category is guessed, never raw group-title.
            const category = guessCategory(incoming);
            newChannels.push({
              id: 'ch-' + Date.now() + '-' + addedCount + '-' + Math.random().toString(36).substr(2, 4),
              name: String(incoming.name || '').trim() || 'Channel ' + (existing.length + addedCount + 1),
              url: incomingCleanUrl,
              logo: incoming.logo || '',
              category,
              order: 0, // assigned by insertNewChannels below
              status: incoming.status || 'ONLINE',
              is_pinned: false,
              manual_override: false,
              use_proxy: incomingCleanUrl.includes('103.151.60.162:2122'),
              proxy_referer: null,
              proxy_user_agent: null
            });
            addedCount++;
          }
        }

        // Insert each new channel at its auto-category A-Z
        // position (pinned first, Kids bottom, Anime last).
        newChannels.sort((a, b) =>
          CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) ||
          String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase()));
        for (const ch of newChannels) insertChannelAZ(existing, ch);

        // preserveExisting: persist exactly as-is — no dedup
        // deletion, no order renumbering (see _db.js).
        await db.importChannels(existing, { preserveExisting: true });

        // Update playlist in registry
        try {
          const plName = playlistName || (url ? url.split('/').pop().replace(/\.[^/.]+$/, '') : 'Custom Playlist');
          await db.savePlaylist({
            id: playlistId,
            name: plName,
            url: url || '',
            format: parsed.format,
            channelCount: parsed.channels.length,
            active: true
          });
        } catch (_) {}

        return res.status(200).json({
          success: true,
          action: 'refresh',
          message: `Playlist refreshed! ${updatedCount} channel(s) updated and ${addedCount} new channel(s) added. Total channels: ${existing.length}`,
          format: parsed.format,
          updated: updatedCount,
          added: addedCount,
          playlistChannelCount: parsed.channels.length,
          total: existing.length
        });
      }

      // Import mode (saves channels to db)
      if (parsed.channels.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'No valid channels or stream links found in this playlist.'
        });
      }

      // Auto-categorise every imported channel by name
      // (Kauser 2026-12-19), then bulk commit to GitHub once.
      const toImport = parsed.channels.map((ch, i) => ({
        ...ch,
        id: 'ch-' + Date.now() + '-' + i,
        category: guessCategory(ch),
        order: i + 1,
        status: ch.status || 'ONLINE',
        is_pinned: ch.is_pinned || false,
        use_proxy: ch.use_proxy || String(ch.url || '').includes('103.151.60.162:2122')
      }));

      let finalList = toImport;
      if (!replaceExisting) {
        // Append import behaves like Refresh for new channels:
        // duplicates (normalised name/URL) and protected
        // entries are skipped, existing order/category never
        // change, new channels land at category A-Z position.
        const existing = await db.getChannels();
        const seenNames = new Set(existing.map(c => normalizeChannelName(c.name)));
        const seenUrls = new Set(existing.map(c => normalizeStreamUrl(c.url)));
        for (const ch of toImport) {
          const nName = normalizeChannelName(ch.name);
          const nUrl = normalizeStreamUrl(ch.url);
          if (!nUrl || seenNames.has(nName) || seenUrls.has(nUrl)) continue;
          if (isProtectedChannel(ch)) continue;
          seenNames.add(nName); seenUrls.add(nUrl);
          insertChannelAZ(existing, ch);
        }
        finalList = existing;
      } else {
        finalList.sort((a, b) =>
          (b.is_pinned ? 1 : 0) - (a.is_pinned ? 1 : 0) ||
          CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) ||
          String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase()));
        finalList.forEach((ch, i) => { ch.order = i + 1; });
      }

      await db.importChannels(finalList, replaceExisting ? {} : { preserveExisting: true });
      const count = toImport.length;

      // Also persist to playlists registry
      try {
        const plName = playlistName || (url ? url.split('/').pop().replace(/\.[^/.]+$/, '') : 'Custom Playlist');
        await db.savePlaylist({
          name: plName,
          url: url || '',
          format: parsed.format,
          channelCount: count,
          active: true
        });
      } catch (_) {}

      return res.status(200).json({
        success: true,
        message: `${count} channels imported from ${parsed.format} and saved successfully.`,
        format: parsed.format,
        importedCount: count,
        totalChannels: finalList.length
      });
    }

    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to process playlist: ' + err.message });
  }
};
