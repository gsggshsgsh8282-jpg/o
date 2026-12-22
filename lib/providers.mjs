// Live provider clients: Cinemeta (metadata/episodes), Dailymotion (direct HLS),
// YouTube (ytId), OpenSubtitles v3 (subtitle tracks). All keyless.

import { parseDuration } from './arabic.mjs';

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export const CINEMETA = 'https://v3-cinemeta.strem.io';
const OPENSUNTITLES = 'https://opensubtitles-v3.strem.io';
const ARCHIVE = 'https://archive.org';

const memoStore = new Map();

/** Memoise an async function result for ttlMs. Failures are never cached. */
export function memo(key, ttlMs, fn) {
  const hit = memoStore.get(key);
  if (hit && hit.expires > Date.now()) return hit.promise;
  const promise = Promise.resolve()
    .then(fn)
    .catch((err) => {
      memoStore.delete(key);
      throw err;
    });
  memoStore.set(key, { expires: Date.now() + ttlMs, promise });
  return promise;
}

/** Drop expired memo entries so the cache does not grow indefinitely. */
export function memoSweep(now = Date.now()) {
  for (const [key, entry] of memoStore) {
    if (entry.expires <= now) memoStore.delete(key);
  }
}

/** Remove every memo entry whose key starts with `prefix` (used by auto-refresh). */
export function memoPurgePrefix(prefix) {
  for (const key of memoStore.keys()) {
    if (key.startsWith(prefix)) memoStore.delete(key);
  }
}

export function memoSize() {
  return memoStore.size;
}

/** Remove one memo entry so transient empty/partial results are not reused. */
export function memoDelete(key) {
  memoStore.delete(key);
}

async function request(url, { headers = {}, timeoutMs = 12000, method = 'GET', body } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      body,
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'User-Agent': BROWSER_UA, Accept: '*/*', ...headers },
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, opts = {}) {
  const res = await request(url, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchText(url, opts = {}) {
  const res = await request(url, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

/* ------------------------------------------------------------------ Cinemeta */

export function cinemetaMeta(imdbId, ttlMs = 6 * 60 * 60 * 1000) {
  return memo(`cm:meta:${imdbId}`, ttlMs, async () => {
    const json = await fetchJson(`${CINEMETA}/meta/series/${imdbId}.json`, { timeoutMs: 15000 });
    return json?.meta || null;
  });
}

export function cinemetaSearchSeries(query, ttlMs = 30 * 60 * 1000) {
  return memo(`cm:search:${query}`, ttlMs, async () => {
    const json = await fetchJson(`${CINEMETA}/catalog/series/top/search=${encodeURIComponent(query)}.json`);
    return Array.isArray(json?.metas) ? json.metas : [];
  });
}

/* --------------------------------------------------------------- Dailymotion */

export function dailymotionSearch(query, limit = 24, ttlMs = 20 * 60 * 1000) {
  return memo(`dm:search:${query}:${limit}`, ttlMs, async () => {
    const url =
      'https://api.dailymotion.com/videos?search=' +
      encodeURIComponent(query) +
      '&fields=id,title,duration,url,thumbnail_360_url,owner.screenname,owner.username&limit=' +
      limit +
      '&sort=relevance&family_filter=false';
    const json = await fetchJson(url, { timeoutMs: 1800 });
    const list = Array.isArray(json?.list) ? json.list : [];
    return list.map((v) => ({
      ...v,
      channel:
        v['owner.screenname'] ||
        v.owner?.screenname ||
        v['owner.username'] ||
        (typeof v.owner === 'string' ? v.owner : '') ||
        '',
    }));
  });
}

/** Resolve a Dailymotion video id into a signed HLS manifest (short cache: URLs expire). */
export function dailymotionVideo(id, ttlMs = 8 * 60 * 1000) {
  return memo(`dm:video:${id}`, ttlMs, async () => {
    const json = await fetchJson(`https://www.dailymotion.com/player/metadata/video/${id}`, {
      headers: { Referer: 'https://www.dailymotion.com/', Origin: 'https://www.dailymotion.com' },
      timeoutMs: 1600,
    });
    const auto = json?.qualities?.auto || [];
    const urls = (Array.isArray(auto) ? auto : Object.values(auto))
      .map((q) => q?.url || q?.value?.url)
      .filter(Boolean);
    const hls = urls.find((u) => u.includes('.m3u8')) || null;
    const mp4 = urls.find((u) => /\.mp4(\?|$)/.test(u)) || null;
    return {
      id,
      title: json?.title || '',
      duration: Number(json?.duration) || 0,
      hls,
      mp4,
      thumbnail: json?.thumbnail_url || '',
    };
  });
}

/* ------------------------------------------------------------------- YouTube */

function sliceJsonObject(html, startIdx) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return html.slice(startIdx, i + 1);
    }
  }
  return null;
}

function collectVideoRenderers(node, out, limit) {
  if (!node || typeof node !== 'object' || out.length >= limit) return;
  if (Array.isArray(node)) {
    for (const child of node) collectVideoRenderers(child, out, limit);
    return;
  }
  if (node.videoRenderer) {
    const items = Array.isArray(node.videoRenderer) ? node.videoRenderer : [node.videoRenderer];
    for (const v of items) {
      const title = v.title?.runs?.map((r) => r.text).join('') || v.title?.simpleText || '';
      const length = v.lengthText?.simpleText || v.thumbnailOverlays?.find((o) => o.thumbnailOverlayTimeStatusRenderer)?.thumbnailOverlayTimeStatusRenderer?.text?.simpleText || '';
      if (v.videoId) {
        out.push({
          id: v.videoId,
          title,
          duration: parseDuration(length),
          lengthText: length,
          channel: v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || '',
          published: v.publishedTimeText?.simpleText || '',
        });
      }
      if (out.length >= limit) return;
    }
  }
  for (const key of Object.keys(node)) {
    if (key === 'videoRenderer') continue;
    collectVideoRenderers(node[key], out, limit);
    if (out.length >= limit) return;
  }
}

// Smooth bursts (web + multiple Stremio episodes) so YouTube is not rate-limited by
// a dozen simultaneous search-page downloads on a 1 vCPU instance.
const YT_FETCH_LIMIT = 6;
let ytFetchActive = 0;
const ytFetchWaiters = [];

function acquireYoutubeSlot() {
  if (ytFetchActive < YT_FETCH_LIMIT) {
    ytFetchActive += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => ytFetchWaiters.push(resolve));
}

function releaseYoutubeSlot() {
  const next = ytFetchWaiters.shift();
  if (next) next();
  else ytFetchActive = Math.max(0, ytFetchActive - 1);
}

const YT_DEFAULT_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const YT_DEFAULT_VERSION = '2.20240726.00.00';
const ytClientConfig = { key: YT_DEFAULT_KEY, version: YT_DEFAULT_VERSION };

function learnYoutubeClient(html) {
  const text = String(html || '');
  const key = text.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1];
  const version = text.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1];
  if (key) ytClientConfig.key = key;
  if (version) ytClientConfig.version = version;
}

async function fetchYoutubeSearchPage(query, limit) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=ar&gl=SA`;
  await acquireYoutubeSlot();
  let html;
  try {
    html = await fetchText(url, {
      headers: { 'Accept-Language': 'ar,en;q=0.8' },
      timeoutMs: 2000,
    });
  } finally {
    releaseYoutubeSlot();
  }
  learnYoutubeClient(html);
  const marker = html.indexOf('ytInitialData');
  if (marker === -1) throw new Error('youtube_search_marker');
  const brace = html.indexOf('{', marker);
  if (brace === -1) throw new Error('youtube_search_payload');
  const raw = sliceJsonObject(html, brace);
  if (!raw) throw new Error('youtube_search_payload');
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('youtube_search_json');
  }
  const out = [];
  collectVideoRenderers(data, out, limit);
  if (!out.length) throw new Error('youtube_search_empty');
  return out;
}

async function fetchYoutubeInnertubeSearch(query, limit) {
  const data = await fetchJson(
    `https://www.youtube.com/youtubei/v1/search?prettyPrint=false&key=${encodeURIComponent(ytClientConfig.key)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept-Language': 'ar,en;q=0.8',
        'X-YouTube-Client-Name': '1',
        'X-YouTube-Client-Version': ytClientConfig.version,
        Origin: 'https://www.youtube.com',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: ytClientConfig.version,
            hl: 'ar',
            gl: 'SA',
          },
        },
        query,
      }),
      timeoutMs: 1300,
    }
  );
  const out = [];
  collectVideoRenderers(data, out, limit);
  if (!out.length) throw new Error('youtube_innertube_empty');
  return out;
}

export function youtubeSearch(query, limit = 16, ttlMs = 20 * 60 * 1000) {
  return memo(`yt:search:${query}:${limit}`, ttlMs, async () => {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await fetchYoutubeSearchPage(query, limit);
      } catch (err) {
        lastError = err;
        // The /results HTML page can hang or be rate-limited after a burst. Fall back
        // immediately to the lighter Innertube search endpoint (same video renderers).
        try {
          return await fetchYoutubeInnertubeSearch(query, limit);
        } catch (fallbackErr) {
          lastError = fallbackErr || lastError;
        }
        const timedOut =
          err?.name === 'AbortError' || /abort|timeout/i.test(String(err?.message || ''));
        // A timed-out page already consumed most of the request budget: do not start an
        // overlapping retry. Fast empty/malformed responses are safe to retry once.
        if (timedOut) break;
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 80));
      }
    }
    // Throw instead of memoizing a transient empty/throttled page for 20 minutes.
    throw lastError || new Error('youtube_search_failed');
  });
}

/* --------------------------------------------------------- Internet Archive */

function firstText(value) {
  if (Array.isArray(value)) return value.filter(Boolean).join(' ');
  return value == null ? '' : String(value);
}

/** Search archive.org public movie items for a Arabic series. Keyless public API. */
export function internetArchiveSearch(query, rows = 24, ttlMs = 20 * 60 * 1000) {
  return memo(`ia:search:${query}:${rows}`, ttlMs, async () => {
    const q = `${query} AND mediatype:(movies)`;
    const url =
      `${ARCHIVE}/advancedsearch.php?q=${encodeURIComponent(q)}` +
      '&fl[]=identifier&fl[]=title&fl[]=description&fl[]=year&fl[]=downloads' +
      `&rows=${rows}&page=1&output=json&sort[]=downloads+desc`;
    const json = await fetchJson(url, { timeoutMs: 1800 });
    const docs = Array.isArray(json?.response?.docs) ? json.response.docs : [];
    return docs
      .filter((d) => d && d.identifier)
      .map((d) => ({
        identifier: String(d.identifier),
        title: firstText(d.title),
        description: firstText(d.description),
        year: d.year || null,
        downloads: Number(d.downloads) || 0,
      }))
      .filter((d) => d.title);
  });
}

/** Full metadata (including the file list) for one archive.org item. */
export function internetArchiveMetadata(identifier, ttlMs = 30 * 60 * 1000) {
  return memo(`ia:meta:${identifier}`, ttlMs, async () => {
    const json = await fetchJson(`${ARCHIVE}/metadata/${encodeURIComponent(identifier)}`, { timeoutMs: 1500 });
    return json || null;
  });
}

/* ------------------------------------------------------ Official channels */

// Signals that a channel/publisher is an official broadcaster or network (used only to rank
// recognized publishers above random re-uploads).
const OFFICIAL_CHANNEL =
  /(?:official|رسمي|الرسمية|mbc|rotana|روتانا|shahid|شاهد|sama|قناة سما|dubai|تلفزيون دبي|abu\s*dhabi|أبوظبي|abu\s*dhabi\s*sports|cbc|dmc|al\s*hayah|الحياة|تلفزيون الكويت|kuwait\s*tv|sbc|ssc|السعودية|الاخبارية|al\s*ekhbaria|ontv|on\s*e|النهار|alnahar|aljazeera|الجزيرة|الجزيرة مباشر|المسيرة|maspero|ماسبيرو|تلفزيون سوريا|syria\s*tv|الشارقة|الشارقة الرياضية|أبوظبي الرياضية|دبي الرياضية|الكأس|beIN|ad\s*sports|art\b)/i;

export function officialSignal(name = '') {
  const text = String(name || '').trim();
  // Production houses such as "Aj Art Production" re-upload episodes and are not broadcasters.
  if (/\baj\s+art\b/i.test(text) || /\bart\s+production\b/i.test(text)) return false;
  return OFFICIAL_CHANNEL.test(text);
}

/* -------------------------------------------------------------- Subtitles */

export function openSubtitles(idPath, ttlMs = 60 * 60 * 1000) {
  return memo(`os:${idPath}`, ttlMs, async () => {
    const json = await fetchJson(`${OPENSUNTITLES}/subtitles/series/${idPath}.json`, { timeoutMs: 15000 });
    return Array.isArray(json?.subtitles) ? json.subtitles : [];
  });
}

export function isArabicLang(lang) {
  return /^(ar|ara|ara-sa|ar-sa|arabic)$/i.test(String(lang || '').trim());
}
