// Modular torrent provider clients configured by the operator.
// Only provider feeds that the operator is authorized to query are loaded:
// the addon ships no bundled indexers or scraped torrent sites.
//
// Configuration comes from TORRENT_PROVIDERS_JSON (array of provider objects):
//   {
//     "id": "authorized-catalogue",
//     "name": "Authorized Catalogue",
//     "type": "json",                 // "json" or "torznab"
//     "baseUrl": "https://example.org/api/torrents",
//     "searchUrl": "https://example.org/api/torrents?q={query}&s={season}&e={episode}",
//     "searchPath": "/search",          // optional, for json providers without searchUrl
//     "searchParam": "q",               // optional query parameter names
//     "seasonParam": "season",
//     "episodeParam": "episode",
//     "categories": [2000],             // optional Torznab categories
//     "resultsPath": "results",         // optional dot-path to a JSON results array
//     "apiKeyEnv": "MY_PROVIDER_KEY",   // credential is read from Settings environment
//     "apiKeyQuery": "apikey",          // optional; defaults to apikey for torznab
//     "apiKeyHeader": "X-API-Key",      // optional header alternative
//     "apiKeyPrefix": "Bearer ",        // optional header value prefix
//     "headers": { "Accept": "application/json" },
//     "trackers": ["udp://tracker.example.org:80/announce"], // optional tracker hints
//     "maxResults": 30,
//     "timeoutMs": 8000,
//     "ttlMs": 180000,
//     "priority": 10
//   }
//
// Search response records may contain any of:
//   title/name, magnet/magnetUri/magneturl, infoHash/infohash/info_hash/hash,
//   size/sizeBytes/length, seeders/seeds, leechers/peers, fileIdx, fileIndex,
//   filename/fileName, language/lang, quality/resolution, source, trackers,
//   season/episode, or a files array [{ index, name, size }].

import crypto from 'node:crypto';

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 400;

let cachedConfigRaw = null;
let cachedConfig = null;
const resultCache = new Map();
const runtime = new Map();

function cleanText(value, max = 200) {
  if (value == null) return '';
  return String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function isPrivateHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '[::1]') return true;
  if (/\.(?:local|internal|localhost)$/.test(host)) return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return true;
  return false;
}

function configuredInternalAllowed(env) {
  return env?.TORRENT_ALLOW_INTERNAL === '1' || env?.TORRENT_ALLOW_INTERNAL === 'true';
}

function sanitizeHeaders(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, raw] of Object.entries(value).slice(0, 30)) {
    const name = String(key).trim();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) continue;
    const v = cleanText(raw, 400);
    if (v) out[name] = v;
  }
  return out;
}

function sanitizeTrackers(value) {
  const list = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\s,]+/)
      : [];
  const out = [];
  for (const raw of list.slice(0, 25)) {
    const tracker = cleanText(raw, 300);
    if (/^(?:https?|udp|wss?):\/\/[^\s]+$/i.test(tracker) && !out.includes(tracker)) out.push(tracker);
  }
  return out.slice(0, 12);
}

function sanitizeExtraParams(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, raw] of Object.entries(value).slice(0, 20)) {
    const name = cleanText(key, 60);
    if (!name || !/^[A-Za-z0-9_.-]+$/.test(name)) continue;
    if (raw == null) continue;
    const v = cleanText(raw, 120);
    if (v) out[name] = v;
  }
  return out;
}

function normalizeProvider(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: { index, reason: 'invalid_entry' } };
  }
  const id = cleanText(raw.id || raw.name || `provider-${index + 1}`, 60).replace(/[^\w.-]+/g, '-');
  if (!id) return { error: { index, reason: 'missing_id' } };

  let type = cleanText(raw.type || 'json', 20).toLowerCase();
  if (type === 'torznab-rss' || type === 'newznab') type = 'torznab';
  if (type !== 'json' && type !== 'torznab') return { error: { index, reason: 'unsupported_type', id } };

  let baseUrl = '';
  const rawSearchUrl = cleanText(raw.searchUrl || raw.search_url, 700);
  const rawBase = cleanText(raw.baseUrl || raw.base_url || raw.url, 700);
  try {
    if (rawBase) {
      const parsed = new URL(rawBase);
      if (!/^https?:$/.test(parsed.protocol)) return { error: { index, reason: 'unsupported_protocol', id } };
      parsed.username = '';
      parsed.password = '';
      baseUrl = parsed.toString();
    }
  } catch {
    return { error: { index, reason: 'invalid_base_url', id } };
  }
  if (rawSearchUrl) {
    try {
      const parsed = new URL(rawSearchUrl);
      if (!/^https?:$/.test(parsed.protocol)) return { error: { index, reason: 'unsupported_protocol', id } };
      parsed.username = '';
      parsed.password = '';
      if (!baseUrl) baseUrl = parsed.origin;
    } catch {
      return { error: { index, reason: 'invalid_search_url', id } };
    }
  }
  if (!baseUrl && !rawSearchUrl) return { error: { index, reason: 'missing_base_url', id } };

  let searchPath = cleanText(raw.searchPath || raw.search_path, 300);
  if (searchPath && !searchPath.startsWith('/')) searchPath = `/${searchPath}`;

  const apiKeyEnv = cleanText(raw.apiKeyEnv || raw.api_key_env, 120);
  if (apiKeyEnv && !/^[A-Z][A-Z0-9_]{1,99}$/.test(apiKeyEnv)) {
    return { error: { index, reason: 'invalid_api_key_env', id } };
  }

  let apiKeyQuery = cleanText(raw.apiKeyQuery || raw.api_key_query, 60);
  let apiKeyHeader = cleanText(raw.apiKeyHeader || raw.api_key_header, 80);
  let apiKeyPrefix = raw.apiKeyPrefix ?? raw.api_key_prefix;
  if (apiKeyEnv && !apiKeyQuery && !apiKeyHeader) {
    if (type === 'torznab') apiKeyQuery = 'apikey';
    else {
      apiKeyHeader = 'Authorization';
      apiKeyPrefix = 'Bearer ';
    }
  }
  if (apiKeyPrefix != null) apiKeyPrefix = String(apiKeyPrefix).slice(0, 40);

  const headers = sanitizeHeaders(raw.headers);
  const resultsPath = cleanText(raw.resultsPath || raw.results_path, 200);
  const categories = (Array.isArray(raw.categories) ? raw.categories : [])
    .map((c) => String(c).trim())
    .filter((c) => /^\d+$/.test(c))
    .slice(0, 12);

  return {
    provider: {
      id,
      name: cleanText(raw.name || id, 80),
      type,
      baseUrl,
      searchUrl: rawSearchUrl,
      searchPath,
      searchParam: cleanText(raw.searchParam || 'q', 40) || 'q',
      seasonParam: cleanText(raw.seasonParam || 'season', 40) || 'season',
      episodeParam: cleanText(raw.episodeParam || 'episode', 40) || 'episode',
      searchType: cleanText(raw.searchType || 'tvsearch', 30) || 'tvsearch',
      categories,
      resultsPath,
      apiKeyEnv,
      apiKeyQuery,
      apiKeyHeader,
      apiKeyPrefix,
      headers,
      trackers: sanitizeTrackers(raw.trackers),
      extraParams: sanitizeExtraParams(raw.extraParams || raw.params),
      maxResults: clampInt(raw.maxResults, 30, 1, 100),
      timeoutMs: clampInt(raw.timeoutMs, 8000, 500, 30000),
      ttlMs: clampInt(raw.ttlMs, 180000, 30000, 1800000),
      priority: Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 0,
    },
  };
}

export function loadTorrentProviders(env = process.env) {
  const raw = String(env?.TORRENT_PROVIDERS_JSON || '').trim();
  if (raw === cachedConfigRaw && cachedConfig) return cachedConfig;

  const config = { providers: [], errors: [] };
  if (!raw) {
    cachedConfigRaw = raw;
    cachedConfig = config;
    return config;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    config.errors.push({ index: -1, reason: 'invalid_json' });
    cachedConfigRaw = raw;
    cachedConfig = config;
    return config;
  }

  const list = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.providers) ? parsed.providers : null;
  if (!list) {
    config.errors.push({ index: -1, reason: 'expected_array' });
    cachedConfigRaw = raw;
    cachedConfig = config;
    return config;
  }

  const seenIds = new Set();
  for (let i = 0; i < list.length && config.providers.length < 20; i += 1) {
    const result = normalizeProvider(list[i], i);
    if (result.error) {
      config.errors.push(result.error);
      continue;
    }
    if (seenIds.has(result.provider.id)) {
      config.errors.push({ index: i, reason: 'duplicate_id', id: result.provider.id });
      continue;
    }
    seenIds.add(result.provider.id);
    config.providers.push(result.provider);
  }
  cachedConfigRaw = raw;
  cachedConfig = config;
  return config;
}

export function clearTorrentProviderCache() {
  resultCache.clear();
}

function joinUrlPath(base, pathname) {
  if (!pathname) return base;
  const url = new URL(base);
  const basePath = url.pathname.replace(/\/+$/, '');
  url.pathname = `${basePath}${pathname}`;
  return url.toString();
}

function applyTemplate(template, values) {
  return String(template)
    .replace(/\{(query|title|season|episode)\}/gi, (_match, key) => {
      const value = values[key.toLowerCase()];
      return encodeURIComponent(value == null ? '' : String(value));
    })
    .replace(/\{(?:s|e)\}/gi, (match) => {
      const key = match.toLowerCase().includes('s') ? 'season' : 'episode';
      return encodeURIComponent(String(values[key] ?? ''));
    });
}

function buildProviderUrl(provider, ctx) {
  const values = {
    query: ctx.query || '',
    title: ctx.title || ctx.query || '',
    season: ctx.season,
    episode: ctx.episode,
  };

  let url;
  if (provider.searchUrl) {
    const templated = applyTemplate(provider.searchUrl, values);
    url = new URL(templated, provider.baseUrl);
  } else {
    const endpoint = joinUrlPath(provider.baseUrl, provider.searchPath);
    url = new URL(endpoint);
    if (provider.type === 'torznab') {
      if (!url.searchParams.has('t')) url.searchParams.set('t', provider.searchType || 'tvsearch');
      if (provider.categories.length && !url.searchParams.has('cat')) {
        url.searchParams.set('cat', provider.categories.join(','));
      }
      if (!url.searchParams.has('q')) url.searchParams.set('q', values.query);
      if (!url.searchParams.has('season')) url.searchParams.set('season', String(values.season));
      if (!url.searchParams.has('ep')) url.searchParams.set('ep', String(values.episode));
    } else {
      if (!url.searchParams.has(provider.searchParam)) url.searchParams.set(provider.searchParam, values.query);
      if (!url.searchParams.has(provider.seasonParam)) url.searchParams.set(provider.seasonParam, String(values.season));
      if (!url.searchParams.has(provider.episodeParam)) url.searchParams.set(provider.episodeParam, String(values.episode));
    }
  }

  for (const [key, value] of Object.entries(provider.extraParams || {})) {
    if (!url.searchParams.has(key)) url.searchParams.set(key, value);
  }
  return { url, templated: Boolean(provider.searchUrl) };
}

function sanitizeTrackersFromXml(value) {
  return sanitizeTrackers(String(value || '').split(/[\s,]+/).slice(0, 12));
}

function decodeXml(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#0?38;|&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#0?39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, num) => String.fromCodePoint(Number(num)));
}

function tagText(block, tag) {
  const match = String(block).match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return match ? decodeXml(match[1]).trim() : '';
}

function tagAttrs(tag) {
  const out = {};
  const source = String(tag || '');
  const re = /([A-Za-z0-9_.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = re.exec(source))) {
    out[match[1].toLowerCase()] = decodeXml(match[2] ?? match[3] ?? '');
  }
  return out;
}

export function parseTorznabXml(xml) {
  const text = String(xml || '');
  const results = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let itemMatch;
  while ((itemMatch = itemRe.exec(text)) && results.length < 120) {
    const block = itemMatch[1];
    const title = tagText(block, 'title');
    const guideline = tagText(block, 'guid');
    const link = tagText(block, 'link');
    const comments = tagText(block, 'comments');
    const attrs = {};
    const attrRe = /<torznab:attr\b([^>]*?)\/?>/gi;
    let attrMatch;
    while ((attrMatch = attrRe.exec(block))) {
      const parsed = tagAttrs(attrMatch[1]);
      const name = String(parsed.name || '').toLowerCase();
      if (name && parsed.value != null && !(name in attrs)) attrs[name] = parsed.value;
    }
    const enclosureMatch = block.match(/<enclosure\b([^>]*?)\/?>/i);
    const enclosure = enclosureMatch ? tagAttrs(enclosureMatch[1]) : {};

    const pick = (...names) => {
      for (const name of names) {
        if (attrs[name] != null && attrs[name] !== '') return attrs[name];
      }
      return '';
    };

    let magnet = '';
    const magnetCandidates = [pick('magneturl', 'magnet_url'), link, guideline, comments];
    for (const candidate of magnetCandidates) {
      if (/^magnet:/i.test(String(candidate || '').trim())) {
        magnet = String(candidate).trim();
        break;
      }
    }

    const trackerList = [];
    const trRe = /<torznab:attr\b([^>]*name\s*=\s*"(?:tracker|trackers)"[^>]*)\/?>/gi;
    let trMatch;
    while ((trMatch = trRe.exec(block))) {
      const parsed = tagAttrs(trMatch[1]);
      trackerList.push(...sanitizeTrackersFromXml(parsed.value));
    }

    results.push({
      title,
      magnet,
      infoHash: pick('infohash', 'info_hash', 'btih'),
      size: pick('size') || enclosure.length || '',
      seeders: pick('seeders', 'seeds'),
      leechers: pick('leechers') || pick('peers'),
      category: pick('category', 'category1000', 'category2000', 'category5000'),
      language: pick('language', 'lang'),
      quality: pick('quality', 'resolution'),
      source: pick('source'),
      season: pick('season'),
      episode: pick('episode'),
      filename: pick('filename', 'file'),
      fileIdx: pick('fileidx', 'fileindex'),
      trackers: trackerList,
    });
  }
  return results;
}

function extractArrayAtPath(value, pathText) {
  if (!pathText) return null;
  const parts = pathText.split('.').map((p) => p.trim()).filter(Boolean);
  let current = value;
  for (const part of parts) {
    if (!current || typeof current !== 'object') return null;
    current = current[part];
  }
  return Array.isArray(current) ? current : null;
}

function extractJsonArray(value, pathText) {
  const direct = extractArrayAtPath(value, pathText);
  if (direct) return direct;
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  const preferred = ['results', 'items', 'torrents', 'data', 'list', 'entries', 'releases'];
  for (const key of preferred) {
    const candidate = value[key];
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === 'object') {
      for (const nestedKey of preferred) {
        if (Array.isArray(candidate[nestedKey])) return candidate[nestedKey];
      }
    }
  }
  for (const candidate of Object.values(value)) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

function cacheKey(provider, ctx) {
  return `${provider.id}:${ctx.season}:${ctx.episode}:${ctx.query}`;
}

function readCache(key) {
  const hit = resultCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    resultCache.delete(key);
    return null;
  }
  return hit.items;
}

function writeCache(key, items, ttlMs) {
  if (resultCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = resultCache.keys().next().value;
    if (oldest != null) resultCache.delete(oldest);
  }
  resultCache.set(key, { items, expiresAt: Date.now() + ttlMs });
}

function noteRuntime(id, patch) {
  const previous = runtime.get(id) || { searches: 0, lastError: null, lastResultCount: 0, lastQueryAt: null };
  runtime.set(id, { ...previous, ...patch });
}

function safeError(error) {
  const name = error?.name || '';
  if (name === 'AbortError' || name === 'TimeoutError') return 'timeout';
  if (name === 'TypeError') return 'network_error';
  const message = String(error?.message || 'provider_error');
  if (/^http_\d{3}$/.test(message)) return message;
  if (message === 'response_too_large' || message === 'invalid_json' || message === 'invalid_xml' || message === 'blocked_host' || message === 'missing_credentials') {
    return message;
  }
  return 'provider_error';
}

function resolveApiKey(provider, env) {
  if (!provider.apiKeyEnv) return '';
  return cleanText(env?.[provider.apiKeyEnv], 500);
}

async function readBoundedText(response) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new Error('response_too_large');
    return text;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancellation errors
      }
      throw new Error('response_too_large');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function searchTorrentProvider(provider, ctx, options = {}) {
  const env = options.env || process.env;
  const key = cacheKey(provider, ctx);
  const cached = readCache(key);
  if (cached) return cached;

  const apiKey = resolveApiKey(provider, env);
  if (provider.apiKeyEnv && !apiKey) {
    noteRuntime(provider.id, { lastError: 'missing_credentials', lastQueryAt: new Date().toISOString() });
    return [];
  }

  const { url } = buildProviderUrl(provider, ctx);
  if (provider.apiKeyEnv && provider.apiKeyQuery && apiKey) url.searchParams.set(provider.apiKeyQuery, apiKey);

  const allowInternal = configuredInternalAllowed(env);
  if (!allowInternal && isPrivateHostname(url.hostname)) {
    noteRuntime(provider.id, { lastError: 'blocked_host', lastQueryAt: new Date().toISOString() });
    return [];
  }

  const headers = {
    'User-Agent': BROWSER_UA,
    Accept:
      provider.type === 'torznab'
        ? 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.1'
        : 'application/json, */*;q=0.1',
    ...provider.headers,
  };
  if (provider.apiKeyEnv && provider.apiKeyHeader && apiKey) {
    headers[provider.apiKeyHeader] = `${provider.apiKeyPrefix || ''}${apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), provider.timeoutMs);
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  try {
    const response = await fetch(url, { method: 'GET', headers, signal: controller.signal, redirect: 'follow' });
    if (!response.ok) throw new Error(`http_${response.status}`);
    const body = await readBoundedText(response);
    let items;
    if (provider.type === 'torznab') {
      items = parseTorznabXml(body);
    } else {
      let json;
      try {
        json = JSON.parse(body);
      } catch {
        throw new Error('invalid_json');
      }
      items = extractJsonArray(json, provider.resultsPath);
    }
    const sliced = Array.isArray(items) ? items.slice(0, provider.maxResults) : [];
    writeCache(key, sliced, provider.ttlMs);
    noteRuntime(provider.id, {
      searches: (runtime.get(provider.id)?.searches || 0) + 1,
      lastError: null,
      lastResultCount: sliced.length,
      lastQueryAt: new Date().toISOString(),
    });
    return sliced;
  } catch (error) {
    noteRuntime(provider.id, { lastError: safeError(error), lastQueryAt: new Date().toISOString() });
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function getTorrentProviderSummary(env = process.env) {
  const config = loadTorrentProviders(env);
  const providers = config.providers.map((provider) => {
    const state = runtime.get(provider.id) || {};
    const hasCredentials = !provider.apiKeyEnv || Boolean(resolveApiKey(provider, env));
    return {
      id: provider.id,
      name: provider.name,
      type: provider.type,
      ready: hasCredentials,
      lastError: hasCredentials ? state.lastError || null : 'missing_credentials',
      lastResultCount: state.lastResultCount || 0,
      searches: state.searches || 0,
      lastQueryAt: state.lastQueryAt || null,
    };
  });
  return {
    configured: providers.length,
    ready: providers.filter((p) => p.ready).length,
    errors: config.errors,
    providers,
  };
}

export function providerFingerprint(provider) {
  return crypto.createHash('sha1').update(`${provider.id}:${provider.type}:${provider.baseUrl}`).digest('hex').slice(0, 8);
}
