// Live provider clients: Cinemeta (metadata/episodes), Dailymotion (direct HLS),
// YouTube (ytId), OpenSubtitles v3 (subtitle tracks). All keyless.

import { parseDuration } from './arabic.mjs';

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export const CINEMETA = 'https://v3-cinemeta.strem.io';
const OPENSUNTITLES = 'https://opensubtitles-v3.strem.io';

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

async function request(url, { headers = {}, timeoutMs = 12000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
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
      '&fields=id,title,duration,url,thumbnail_360_url,owner.screenname&limit=' +
      limit +
      '&sort=relevance&family_filter=false';
    const json = await fetchJson(url, { timeoutMs: 15000 });
    return Array.isArray(json?.list) ? json.list : [];
  });
}

/** Resolve a Dailymotion video id into a signed HLS manifest (short cache: URLs expire). */
export function dailymotionVideo(id, ttlMs = 8 * 60 * 1000) {
  return memo(`dm:video:${id}`, ttlMs, async () => {
    const json = await fetchJson(`https://www.dailymotion.com/player/metadata/video/${id}`, {
      headers: { Referer: 'https://www.dailymotion.com/', Origin: 'https://www.dailymotion.com' },
      timeoutMs: 15000,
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

export function youtubeSearch(query, limit = 16, ttlMs = 20 * 60 * 1000) {
  return memo(`yt:search:${query}:${limit}`, ttlMs, async () => {
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=ar&gl=SA`;
    const html = await fetchText(url, {
      headers: { 'Accept-Language': 'ar,en;q=0.8' },
      timeoutMs: 15000,
    });
    const marker = html.indexOf('ytInitialData');
    if (marker === -1) return [];
    const brace = html.indexOf('{', marker);
    if (brace === -1) return [];
    const raw = sliceJsonObject(html, brace);
    if (!raw) return [];
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return [];
    }
    const out = [];
    collectVideoRenderers(data, out, limit);
    return out;
  });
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
