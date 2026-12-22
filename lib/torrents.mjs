// Torrent stream resolution for configured, authorized provider feeds.
// No indexers are bundled here: providers come from TORRENT_PROVIDERS_JSON
// (see lib/torrent-providers.mjs). Every torrent returned is mapped to a
// Stremio infoHash/fileIdx pair so Stremio can play while downloading.

import { matchesSeries, norm } from './arabic.mjs';
import { loadTorrentProviders, searchTorrentProvider } from './torrent-providers.mjs';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const VIDEO_EXT = /\.(?:mkv|mp4|m4v|avi|mov|webm|ts|m2ts|mpg|mpeg|wmv|flv)$/i;
const NON_VIDEO_EXT = /\.(?:nfo|txt|jpg|jpeg|png|srt|sub|ass|vtt|idx|rar|zip|7z|sfv|md5|url|m3u|m3u8)$/i;
const BAD_RELEASE =
  /(?:^|[\s._-])(?:sample|trail(?:er)?|teaser|promo|t\.?s|cam|hd-?cam)(?=$|[\s._-])|(?:تريلر|تریلر|إعلان|اعلان|برومو|كواليس|مقطع|مهرجان)/i;
const MIN_VIDEO_BYTES = 10 * 1024 * 1024; // 10 MB — filter samples/extras when a size is known

const QUALITY_UNIT = { tb: 1e12, gb: 1e9, gib: 1e9, mb: 1e6, mib: 1e6, kb: 1e3, kib: 1024, b: 1 };
const TRACKER_RE = /^(?:https?|udp|wss?):\/\/[^\s]+$/i;

function cleanText(value, max = 200) {
  if (value == null) return '';
  return String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function firstValue(...values) {
  for (const value of values) {
    if (Array.isArray(value)) {
      if (value.length) return value[0];
    } else if (value != null && value !== '') {
      return value;
    }
  }
  return null;
}

function firstText(...values) {
  const value = firstValue(...values);
  return value == null ? '' : cleanText(value, 240);
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toCount(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  const text = String(value).trim();
  if (!text) return null;
  const direct = Number(text);
  if (Number.isFinite(direct) && direct >= 0) return Math.round(direct);
  const match = text.match(/\d[\d,]*/);
  if (!match) return null;
  const parsed = Number(match[0].replace(/,/g, ''));
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : null;
}

export function parseSizeBytes(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  const text = String(value).trim();
  if (!text) return 0;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  }
  const match = text.match(/(\d+(?:[.,]\d+)?)\s*(tb|gib|gb|mib|mb|kib|kb|bytes?|b)(?![A-Za-z])/i);
  if (!match) return 0;
  const amount = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  let unit = match[2].toLowerCase().replace(/^bytes$/, 'b');
  if (unit === 'bytes') unit = 'b';
  const factor = QUALITY_UNIT[unit] || 1;
  return Math.round(amount * factor);
}

export function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)} TB`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(0)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} KB`;
  return `${Math.round(n)} B`;
}

function base32ToHex(value) {
  const source = String(value || '').toUpperCase().replace(/=+$/, '');
  if (!/^[A-Z2-7]+$/.test(source)) return null;
  let bits = 0;
  let buffer = 0;
  const bytes = [];
  for (const char of source) {
    const idx = BASE32.indexOf(char);
    if (idx < 0) return null;
    buffer = ((buffer << 5) | idx) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bytes.push((buffer >> (bits - 8)) & 0xff);
      bits -= 8;
      buffer &= (1 << bits) - 1;
    }
  }
  return bytes.length === 20 ? Buffer.from(bytes).toString('hex') : null;
}

export function normalizeInfoHash(value) {
  if (value == null) return null;
  let text = String(value).trim();
  if (!text) return null;
  const urn = text.match(/urn:btih:([A-Za-z0-9]+)/i);
  if (urn) text = urn[1];
  if (/^[a-fA-F0-9]{40}$/.test(text)) return text.toLowerCase();
  if (/^[A-Za-z2-7]{32}$/.test(text)) return base32ToHex(text);
  return null;
}

export function parseMagnetUri(value) {
  const text = String(value || '').trim();
  if (!/^magnet:\?/i.test(text)) return null;
  let params;
  try {
    params = new URLSearchParams(text.slice(text.indexOf('?') + 1));
  } catch {
    return null;
  }
  let infoHash = null;
  for (const xt of params.getAll('xt')) {
    const hash = normalizeInfoHash(xt);
    if (hash) {
      infoHash = hash;
      break;
    }
  }
  if (!infoHash) return null;
  const trackers = params
    .getAll('tr')
    .map((tr) => cleanText(tr, 300))
    .filter((tr) => TRACKER_RE.test(tr) && !tr.includes(' '));
  return {
    infoHash,
    displayName: cleanText(params.get('dn') || '', 200),
    trackers: [...new Set(trackers)].slice(0, 20),
  };
}

export function buildMagnet(infoHash, displayName = '', trackers = []) {
  const params = new URLSearchParams();
  params.set('xt', `urn:btih:${infoHash}`);
  if (displayName) params.set('dn', cleanText(displayName, 180));
  for (const tracker of trackers.slice(0, 20)) {
    if (TRACKER_RE.test(tracker) && !tracker.includes(' ')) params.append('tr', tracker);
  }
  return `magnet:?${params.toString()}`;
}

export function normalizeQuality(value) {
  const text = cleanText(value, 80).toLowerCase();
  if (!text) return null;
  if (/(?:^|\b)(?:2160p|4k|uhd)(?:\b|$)|3840\s*x\s*2160/.test(text)) return { label: '4K', rank: 4 };
  if (/(?:^|\b)1080p(?:\b|$)|1920\s*x\s*1080/.test(text)) return { label: '1080p', rank: 3 };
  if (/(?:^|\b)720p(?:\b|$)|1280\s*x\s*720/.test(text)) return { label: '720p', rank: 2 };
  if (/(?:^|\b)(?:480p|sd)(?:\b|$)|854\s*x\s*480/.test(text)) return { label: '480p', rank: 1 };
  if (/(?:^|\b)360p(?:\b|$)|640\s*x\s*360/.test(text)) return { label: '360p', rank: 0 };
  return null;
}

function detectLanguage(explicit, text) {
  const rawExplicit = cleanText(explicit, 80);
  const lowerExplicit = rawExplicit.toLowerCase();
  if (rawExplicit) {
    if (/عرب|عربي|عربية|عربى|\barab(?:ic)?\b|\bara\b|\bar\b/.test(lowerExplicit)) return 'العربية';
    if (/إنجليزي|انجليزي|إنجليزية|انجليزية|english|\beng\b|\ben\b/.test(lowerExplicit)) return 'الإنجليزية';
    if (/multi|dual|لغات متعددة|متعدد/.test(lowerExplicit)) return 'لغات متعددة';
    return rawExplicit;
  }
  const lower = cleanText(text, 400).toLowerCase();
  if (/عرب[يى]|عربية|عربي|arabic|\bara\b/.test(lower)) return 'العربية';
  if (/english|إنجليزي|انجليزي|\beng\b/.test(lower)) return 'الإنجليزية';
  if (/multi(?:-|\s)?audio|dual\s*audio|لغات متعددة/.test(lower)) return 'لغات متعددة';
  return null;
}

function detectSourceType(explicit, text) {
  const hay = cleanText(`${explicit || ''} ${text || ''}`, 400).toUpperCase();
  if (/BLU[\s-]?RAY|BDRIP|BRRIP|REMUX/.test(hay)) return 'BluRay';
  if (/WEB[\s.-]?DL|WEBDL/.test(hay)) return 'WEB-DL';
  if (/WEB[\s.-]?RIP|WEBRIP/.test(hay)) return 'WEBRip';
  if (/HDTV/.test(hay)) return 'HDTV';
  if (/HDRIP/.test(hay)) return 'HDRip';
  if (/DVDRIP|DVD/.test(hay)) return 'DVD';
  return '';
}

/**
 * Parse season/episode markers from a release name. Supports S01E02, 1x02,
 * Season 1, Arabic "الموسم 1", "الحلقة 2", "الجزء 1" and "2 من 30".
 */
export function parseEpisodeInfo(rawText = '') {
  const text = norm(rawText);
  const seasons = new Set();
  const episodes = new Set();
  const addNumber = (set, value) => {
    const n = parseInt(value, 10);
    if (Number.isFinite(n) && n >= 0 && n < 10000) set.add(n);
  };

  for (const match of text.matchAll(/\bs(\d{1,2})\s*e(\d{1,3})\b/g)) {
    addNumber(seasons, match[1]);
    addNumber(episodes, match[2]);
  }
  for (const match of text.matchAll(/\b(\d{1,2})\s*x\s*(\d{1,3})\b/g)) {
    addNumber(seasons, match[1]);
    addNumber(episodes, match[2]);
  }
  for (const match of text.matchAll(/\bs(\d{1,2})\b/g)) addNumber(seasons, match[1]);
  const seasonPatterns = [
    /(?:season|series)\s*(\d{1,2})/g,
    /(?:الموسم|موسم|الجزء|الجز|جزء|جز|part)\s*(?:ال)?(\d{1,2})/g,
  ];
  for (const pattern of seasonPatterns) {
    for (const match of text.matchAll(pattern)) addNumber(seasons, match[1]);
  }
  const episodePatterns = [
    /\b(?:episode|ep|e)\s*(\d{1,3})\b/g,
    /(?:الحلقه|حلقه)\s*(\d{1,3})/g,
    /(?:^|\s)ح\s*(\d{1,3})(?=\s|$)/g,
    /(\d{1,3})\s*من\s*\d{1,3}/g,
  ];
  for (const pattern of episodePatterns) {
    for (const match of text.matchAll(pattern)) addNumber(episodes, match[1]);
  }
  return { seasons: [...seasons], episodes: [...episodes] };
}

function normalizeRawQuality(value) {
  const explicit = cleanText(value, 60);
  if (!explicit) return { label: '', rank: 0 };
  const normalized = normalizeQuality(explicit);
  if (normalized) return normalized;
  return { label: explicit, rank: 0 };
}

function normalizeFileList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (let i = 0; i < value.length && out.length < 300; i += 1) {
    const raw = value[i];
    if (typeof raw === 'string') {
      out.push({ index: i, name: cleanText(raw, 260), size: 0 });
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const name = firstText(raw.name, raw.filename, raw.fileName, raw.path, raw.file);
    if (!name) continue;
    const indexValue = toCount(firstValue(raw.index, raw.fileIdx, raw.fileIndex, raw.id));
    const size = parseSizeBytes(firstValue(raw.size, raw.sizeBytes, raw.length, raw.bytes));
    out.push({ index: indexValue == null ? i : indexValue, name, size });
  }
  return out;
}

function normalizeTrackers(raw) {
  const value = firstValue(raw.trackers, raw.tracker, raw.trackerList);
  const list = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\s,]+/)
      : [];
  return [...new Set(list.map((tr) => cleanText(tr, 300)).filter((tr) => TRACKER_RE.test(tr) && !tr.includes(' ')))].slice(
    0,
    20
  );
}

/** Convert one provider record into a normalized internal candidate. */
export function normalizeTorrentRecord(raw, provider) {
  if (!raw || typeof raw !== 'object') return null;

  const candidateMagnets = [
    raw.magnet,
    raw.magnetUri,
    raw.magnet_uri,
    raw.magnetUrl,
    raw.magneturl,
    raw.magnet_link,
    raw.magnetLink,
    raw.link,
    raw.url,
  ];
  let sourceMagnet = '';
  for (const candidate of candidateMagnets) {
    if (typeof candidate === 'string' && /^magnet:/i.test(candidate.trim())) {
      sourceMagnet = candidate.trim();
      break;
    }
  }

  let infoHash = null;
  for (const field of [raw.infoHash, raw.infohash, raw.info_hash, raw.hash, raw.btih, raw.xt]) {
    const normalized = normalizeInfoHash(field);
    if (normalized) {
      infoHash = normalized;
      break;
    }
  }
  const parsedMagnet = sourceMagnet ? parseMagnetUri(sourceMagnet) : null;
  if (parsedMagnet) {
    if (infoHash && parsedMagnet.infoHash !== infoHash) return null;
    infoHash = parsedMagnet.infoHash;
  }
  if (!infoHash) return null;

  const title = firstText(raw.title, raw.name, raw.releaseTitle, raw.release_name, raw.displayTitle, raw.description);
  const fileNameRaw = firstText(raw.filename, raw.fileName, raw.file_name, raw.file, raw.path, raw.filePath);
  const fileName = fileNameRaw ? fileNameRaw.split(/[\\/]/).pop() : '';
  const titleAndFile = `${title} ${fileName}`;
  if (!title && !fileName) return null;

  const files = normalizeFileList(firstValue(raw.files, raw.fileList, raw.contents));
  const sizeBytes =
    parseSizeBytes(
      firstValue(
        raw.sizeBytes,
        raw.size_bytes,
        raw.size,
        raw.length,
        raw.fileSize,
        raw.filesize,
        raw.totalSize,
        raw.total_size,
        raw.enclosureLength,
        raw.enclosure?.length
      )
    ) || parseSizeBytes(titleAndFile);

  const seeders = toCount(firstValue(raw.seeders, raw.seeds, raw.seed, raw.seedCount, raw.seed_count));
  const leechers = toCount(firstValue(raw.leechers, raw.leech, raw.leeches, raw.peers, raw.peerCount, raw.peer_count));
  const explicitFileIdx = toCount(firstValue(raw.fileIdx, raw.fileIndex, raw.file_index, raw.fileidx, raw.fileindex));
  const declaredSeason = toCount(firstValue(raw.season, raw.seasonNumber, raw.season_number));
  const declaredEpisode = toCount(firstValue(raw.episode, raw.episodeNumber, raw.episode_number, raw.ep));
  const rawQuality = firstText(raw.quality, raw.videoQuality, raw.video_quality, raw.resolution);
  const rawLanguage = firstValue(raw.language, raw.languages, raw.lang, raw.audio, raw.audioLanguage);
  const rawSource = firstText(raw.source, raw.sourceType, raw.source_type);

  const trackers = [...new Set([...(parsedMagnet?.trackers || []), ...(provider?.trackers || []), ...normalizeTrackers(raw)])].slice(
    0,
    20
  );
  const displayName = cleanText(parsedMagnet?.displayName || title || fileName, 180);
  const magnet = buildMagnet(infoHash, displayName, trackers);

  return {
    providerId: provider?.id || 'torrent',
    providerName: provider?.name || provider?.id || 'Torrent',
    providerPriority: Number(provider?.priority) || 0,
    infoHash,
    magnet,
    title: title || fileName,
    fileName,
    files,
    explicitFileIdx,
    sizeBytes,
    seeders,
    leechers,
    trackers,
    declaredSeason,
    declaredEpisode,
    rawQuality,
    rawLanguage,
    rawSource,
  };
}

function seriesMatchesText(text, item) {
  const hay = norm(text);
  const names = [item.ar, item.en, ...(Array.isArray(item.altTitles) ? item.altTitles : [])].filter(Boolean);
  return names.some((name) => matchesSeries(hay, name));
}

function inspectEpisodeParts(parts, ctx, base) {
  let seasonSignal = false;
  let episodeSignal = false;

  for (const part of parts) {
    const info = parseEpisodeInfo(part);
    if (info.seasons.length) {
      seasonSignal = true;
      if (!info.seasons.includes(ctx.season)) return false;
    }
    if (info.episodes.length) {
      episodeSignal = true;
      if (!info.episodes.includes(ctx.episode)) return false;
    }
  }
  if (base.declaredSeason != null) {
    if (base.declaredSeason !== ctx.season) return false;
    seasonSignal = true;
  }
  if (base.declaredEpisode != null) {
    if (base.declaredEpisode !== ctx.episode) return false;
    episodeSignal = true;
  }
  if (!episodeSignal) return false;
  if (!seasonSignal && ctx.season > 1) return false;
  return true;
}

function cleanFileName(name) {
  return cleanText(String(name || '').split(/[\\/]/).pop(), 220);
}

function buildTorrentStream(base, ctx, file) {
  const filename = cleanFileName(file?.name || base.fileName || base.title);
  const combinedText = cleanText(`${base.title} ${filename}`, 500);
  const quality =
    normalizeRawQuality(base.rawQuality).label
      ? normalizeRawQuality(base.rawQuality)
      : normalizeQuality(combinedText) || { label: 'غير محددة', rank: 0 };
  const language = detectLanguage(base.rawLanguage, combinedText);
  const sourceType = detectSourceType(base.rawSource, combinedText);
  const sizeBytes = Number(file?.size || base.sizeBytes || 0) || 0;
  const sizeLabel = formatSize(sizeBytes);

  const fileIdx = file?.index;
  if (!Number.isInteger(fileIdx) || fileIdx < 0) return null;

  const seederScore = base.seeders == null ? 0 : Math.min(base.seeders, 1000);
  const leecherScore = base.leechers == null ? 0 : Math.min(base.leechers, 300);
  const score = seederScore * 10 + leecherScore + quality.rank * 8 + (language === 'العربية' ? 3 : 0) + base.providerPriority * 5;

  const titleParts = [base.title || filename, quality.label];
  if (sizeLabel) titleParts.push(sizeLabel);
  if (sourceType) titleParts.push(sourceType);
  if (language) titleParts.push(language);
  if (base.seeders != null) titleParts.push(`${base.seeders} بذرة`);
  if (base.leechers != null) titleParts.push(`${base.leechers} من peers`);

  return {
    name: `${base.providerName} • Torrent`,
    provider: `torrent:${base.providerId}`,
    providerId: base.providerId,
    providerName: base.providerName,
    sourceType: 'torrent',
    kind: 'torrent',
    title: titleParts.filter(Boolean).join(' • '),
    statusLabel: 'Torrent',
    torrent: {
      infoHash: base.infoHash,
      fileIdx,
      magnet: base.magnet,
      filename,
      trackers: base.trackers,
    },
    infoHash: base.infoHash,
    fileIdx,
    magnetUrl: base.magnet,
    fileName: filename,
    trackers: base.trackers,
    quality: quality.label,
    qualityRank: quality.rank,
    sizeBytes,
    sizeLabel,
    language,
    seeders: base.seeders,
    leechers: base.leechers,
    seedersLabel: base.seeders != null ? String(base.seeders) : '',
    verified: true,
    official: false,
    score,
    behaviorHints: {
      bingeGroup: `arabic-series-torrent-${base.providerId}-${ctx.item.id}-s${ctx.season}`,
      filename,
    },
    description: [
      'Torrent • Stremio built-in playback',
      base.providerName,
      quality.label,
      sizeLabel,
      language,
      base.seeders != null ? `${base.seeders} seeders` : '',
      base.leechers != null ? `${base.leechers} peers` : '',
    ]
      .filter(Boolean)
      .join(' • '),
  };
}

function matchRecord(base, ctx) {
  if (!base) return [];
  const partsBase = [base.title, base.fileName];
  if (BAD_RELEASE.test(`${base.title} ${base.fileName}`)) return [];
  if (!seriesMatchesText(partsBase.join(' '), ctx.item)) return [];
  if (base.files.length) {
    const videoFiles = base.files
      .filter((file) => VIDEO_EXT.test(file.name) && !NON_VIDEO_EXT.test(file.name))
      .filter((file) => !BAD_RELEASE.test(file.name));
    if (!videoFiles.length) return [];

    const decorated = [];
    for (const file of videoFiles) {
      if (file.size && file.size < MIN_VIDEO_BYTES) continue;
      const parts = [...partsBase, file.name];
      if (!seriesMatchesText(parts.join(' '), ctx.item)) continue;
      if (!inspectEpisodeParts(parts, ctx, base)) continue;
      const fileInfo = parseEpisodeInfo(file.name);
      decorated.push({ file, hasFileEpisode: fileInfo.episodes.length > 0 });
    }
    if (!decorated.length) return [];

    let chosen;
    if (base.explicitFileIdx != null) {
      chosen = decorated.filter((d) => d.file.index === base.explicitFileIdx);
      if (!chosen.length) return [];
    } else {
      const withMarkers = decorated.filter((d) => d.hasFileEpisode);
      if (withMarkers.length) chosen = withMarkers.slice(0, 3);
      else chosen = [...decorated].sort((a, b) => (b.file.size || 0) - (a.file.size || 0)).slice(0, 1);
    }
    return chosen
      .map((d) => {
        const sizeBytes = d.file.size || (base.files.length === 1 ? base.sizeBytes : 0);
        return buildTorrentStream(base, ctx, { index: d.file.index, name: d.file.name, size: sizeBytes });
      })
      .filter(Boolean);
  }

  if (base.fileName && NON_VIDEO_EXT.test(base.fileName)) return [];
  if (base.sizeBytes && base.sizeBytes < MIN_VIDEO_BYTES) return [];
  if (!inspectEpisodeParts(partsBase, ctx, base)) return [];
  if (base.explicitFileIdx == null) return [];
  return [buildTorrentStream(base, ctx, { index: base.explicitFileIdx, name: base.fileName || base.title, size: base.sizeBytes })];
}

function buildTorrentQueries(item) {
  const queries = [];
  for (const value of [item.ar, item.en]) {
    const query = cleanText(value, 80);
    if (query && !queries.some((existing) => norm(existing) === norm(query))) queries.push(query);
  }
  return queries.slice(0, 2);
}

function compareTorrentStreams(a, b) {
  const seedersA = a.seeders == null ? -1 : a.seeders;
  const seedersB = b.seeders == null ? -1 : b.seeders;
  return (
    seedersB - seedersA ||
    b.qualityRank - a.qualityRank ||
    b.score - a.score ||
    (b.sizeBytes || 0) - (a.sizeBytes || 0)
  );
}

export async function resolveTorrentStreams(item, season, episode, options = {}) {
  const env = options.env || process.env;
  const config = loadTorrentProviders(env);
  if (!config.providers.length) return [];

  const ctx = { item, season, episode };
  const queries = buildTorrentQueries(item);
  if (!queries.length) return [];

  const collected = [];
  for (const provider of config.providers) {
    const providerCandidates = [];
    for (const query of queries) {
      const rawList = await searchTorrentProvider(provider, { query, title: query, season, episode }, { env, signal: options.signal });
      for (const raw of rawList) {
        const base = normalizeTorrentRecord(raw, provider);
        if (!base) continue;
        providerCandidates.push(...matchRecord(base, ctx));
      }
      if (providerCandidates.filter((c) => (c.seeders || 0) > 0).length >= 4) break;
    }
    collected.push(...providerCandidates);
  }

  const sorted = collected.sort(compareTorrentStreams);
  const seen = new Set();
  const unique = [];
  for (const stream of sorted) {
    const key = `${stream.infoHash}:${stream.fileIdx}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(stream);
    if (unique.length >= 30) break;
  }
  return unique;
}

export function parseTorrentRelease(text) {
  const combined = cleanText(text, 300);
  return {
    quality: normalizeQuality(combined) || null,
    language: detectLanguage('', combined),
    sizeBytes: parseSizeBytes(combined),
    episode: parseEpisodeInfo(combined),
  };
}
