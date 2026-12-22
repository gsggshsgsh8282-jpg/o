// Stream health probes: confirm a stream URL is live and actually playable before exposing it.
// Results are cached briefly (positive longer than negative) so repeated clicks are fast.

const POS_TTL = 12 * 60 * 1000;
const NEG_TTL = 2 * 60 * 1000;
const MAX_CACHE = 1200;

const cache = new Map();
const stats = { probes: 0, passed: 0, failed: 0 };

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function cacheGet(key) {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  if (hit) cache.delete(key);
  return undefined;
}

function cacheSet(key, value, ok) {
  cache.set(key, { value, expires: Date.now() + (ok ? POS_TTL : NEG_TTL) });
  if (cache.size > MAX_CACHE) {
    const now = Date.now();
    for (const [k, entry] of cache) {
      if (entry.expires <= now) cache.delete(k);
    }
    // Still too large: drop the oldest entries (Map preserves insertion order).
    while (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
}

async function withDeadline(timeoutMs, fn) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fn(ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
}

function netError(err) {
  return err?.name === 'AbortError' ? 'timeout' : err?.message || 'network_error';
}

async function readSnippet(res, maxBytes = 2048) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const take = value.subarray(0, maxBytes - total);
        chunks.push(Buffer.from(take.buffer, take.byteOffset, take.byteLength));
        total += take.length;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Probe a Dailymotion signed HLS manifest. First tries a clean request (no special headers);
 * if that fails, retries with Dailymotion referer so we know whether proxyHeaders are required.
 */
export async function probeDailymotionHls(url) {
  if (!url) return { ok: false, reason: 'missing_url', requiresHeaders: false };
  const key = `hls:${url}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  stats.probes += 1;
  const attempt = async (headers) =>
    withDeadline(1500, async (signal) => {
      const res = await fetch(url, {
        signal,
        redirect: 'follow',
        headers: { 'User-Agent': UA, Accept: '*/*', ...headers },
      });
      if (!res.ok) return { ok: false, status: res.status, reason: `HTTP ${res.status}` };
      const text = await res.text();
      const ok = text.includes('#EXTM3U');
      return { ok, status: res.status, reason: ok ? '' : 'not_m3u8' };
    }).catch((err) => ({ ok: false, reason: netError(err) }));

  let result = await attempt({});
  let requiresHeaders = false;
  if (!result.ok) {
    const withHeaders = await attempt({
      Referer: 'https://www.dailymotion.com/',
      Origin: 'https://www.dailymotion.com',
    });
    if (withHeaders.ok) {
      result = withHeaders;
      requiresHeaders = true;
    }
  }
  const value = { ...result, requiresHeaders: result.ok ? requiresHeaders : false };
  if (value.ok) stats.passed += 1;
  else stats.failed += 1;
  cacheSet(key, value, value.ok);
  return value;
}

/** Probe a direct video URL (MP4) with a small Range request, rejecting HTML error pages. */
export async function probeDirectVideo(url) {
  if (!url) return { ok: false, reason: 'missing_url' };
  const key = `video:${url}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  stats.probes += 1;
  const result = await withDeadline(2800, async (signal) => {
    const res = await fetch(url, {
      signal,
      redirect: 'follow',
      headers: {
        'User-Agent': UA,
        Accept: 'video/*,audio/*,*/*;q=0.8',
        Range: 'bytes=0-2047',
      },
    });
    if (!(res.status === 200 || res.status === 206)) {
      return { ok: false, status: res.status, reason: `HTTP ${res.status}` };
    }
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const snippet = await readSnippet(res, 512);
    const looksHtml = /^\s*(?:<!doctype|<html)/i.test(snippet);
    const videoLike =
      contentType.startsWith('video/') ||
      contentType.startsWith('audio/') ||
      contentType.includes('octet-stream') ||
      contentType.includes('mp4') ||
      contentType.includes('matroska');
    const ok = !looksHtml && (videoLike || res.status === 206);
    return { ok, status: res.status, reason: ok ? '' : looksHtml ? 'html_page' : 'not_video' };
  }).catch((err) => ({ ok: false, reason: netError(err) }));

  if (result.ok) stats.passed += 1;
  else stats.failed += 1;
  cacheSet(key, result, result.ok);
  return result;
}

/** Probe a YouTube video id via the public oEmbed endpoint (200 + real title/author). */
export async function probeYouTube(id) {
  if (!/^[\w-]{11}$/.test(String(id || ''))) return { ok: false, reason: 'bad_id' };
  const key = `yt:${id}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  stats.probes += 1;
  const result = await withDeadline(1800, async (signal) => {
    const watchUrl = `https://www.youtube.com/watch?v=${id}`;
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
      { signal, redirect: 'follow', headers: { 'User-Agent': UA, Accept: 'application/json' } }
    );
    if (!res.ok) return { ok: false, status: res.status, reason: `HTTP ${res.status}` };
    const json = await res.json().catch(() => null);
    const ok = Boolean(json && json.title && json.author_name);
    return { ok, status: res.status, reason: ok ? '' : 'invalid_oembed', title: json?.title || '' };
  }).catch((err) => ({ ok: false, reason: netError(err) }));

  if (result.ok) stats.passed += 1;
  else stats.failed += 1;
  cacheSet(key, result, result.ok);
  return result;
}

export function healthStats() {
  return { ...stats, cached: cache.size };
}

export function clearHealthCache() {
  cache.clear();
}
