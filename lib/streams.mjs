// Stream resolution: finds real, playable sources for a requested series episode.
// Providers: Dailymotion (signed HLS/MP4), YouTube (ytId) and Internet Archive (direct MP4).
// Every returned source has been probed for liveness/playability (see lib/health.mjs), and
// episode/season verification is enforced before a candidate is marked as a verified match.

import {
  findEpisodeNumbers,
  findSeasonNumber,
  formatDuration,
  matchesSeries,
  norm,
  parseDuration,
} from './arabic.mjs';
import {
  dailymotionSearch,
  dailymotionVideo,
  internetArchiveMetadata,
  internetArchiveSearch,
  memo,
  memoDelete,
  officialSignal,
  youtubeSearch,
} from './providers.mjs';
import { probeDailymotionHls, probeDirectVideo, probeYouTube } from './health.mjs';
import { resolveTorrentStreams } from './torrents.mjs';

const MIN_DURATION = 420; // seconds — filters out clips, trailers and promos
const MAX_DURATION = 9000;
const STREAMS_TTL = 4 * 60 * 1000;
// Stremio clients give up on slow addon responses and show an empty source list.
// Resolve providers in parallel and return verified/partial sources inside this budget.
const STREAM_BUDGET_MS = Math.max(
  2500,
  Math.min(15000, parseInt(process.env.STREAM_BUDGET_MS, 10) || 4300)
);
const STREAM_GRACE_MS = Math.max(150, Math.min(2500, parseInt(process.env.STREAM_GRACE_MS, 10) || 220));
const PROVIDER_LIMITS = { dailymotion: 3, youtube: 4, internetarchive: 2 };
const FALLBACK_LIMITS = { dailymotion: 1, youtube: 2, internetarchive: 1 };

const BAD_TITLE_PATTERNS =
  /(?:trailer|teaser|تريلر|تریلر|إعلان|اعلان|مقطع|مشهد|لقاء|حوار|برومو|promo|behind the scenes|كواليس|اغنية|أغنية|مهرجان)/i;

function cleanText(value, max = 160) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function safeFilename(item, season, episode, ext) {
  const base = cleanText(`${item.ar || item.en || item.id} S${season}E${episode}`, 80).replace(
    /[\\/:*?"<>|]+/g,
    ' '
  );
  return `${base}.${ext}`;
}

function bingeGroup(provider, itemId, season) {
  return `arabic-series-${provider}-${itemId}-s${season}`;
}

function descriptionFor(providerLabel, candidate) {
  const parts = [providerLabel];
  if (candidate.verified) parts.push('مطابقة مؤكدة للعنوان ورقم الحلقة');
  else parts.push('نتيجة عامة للعمل — لم يتأكد رقم الحلقة');
  if (candidate.official) parts.push('ناشر رسمي/معروف');
  parts.push('رابط متحقق ويعمل');
  return parts.join(' • ');
}

/** Score one candidate video against the requested item/season/episode. Returns null if rejected. */
function scoreCandidate(video, ctx) {
  const rawTitle = String(video.title || '');
  const hay = norm(rawTitle);
  const names = [ctx.item.ar, ctx.item.en, ...(ctx.item.altTitles || [])].filter(Boolean);
  if (!names.some((name) => matchesSeries(hay, name))) return null;
  if (BAD_TITLE_PATTERNS.test(rawTitle)) return null;

  const duration = Number(video.duration) || 0;
  if (duration && (duration < MIN_DURATION || duration > MAX_DURATION)) return null;

  const seasonFound = findSeasonNumber(rawTitle);
  const multiSeason = Array.isArray(ctx.item.seasons) && ctx.item.seasons.length > 1;
  if (seasonFound && seasonFound !== ctx.season) return null;
  // For later seasons of a multi-season series, refuse ambiguous uploads without a season marker:
  // an untagged episode 4 is most likely season 1, not season 7.
  if (multiSeason && ctx.season > 1 && seasonFound !== ctx.season) return null;

  const { explicit, loose } = findEpisodeNumbers(rawTitle);
  let verified = false;
  let looseMatch = false;
  if (explicit.length) {
    // An explicit episode marker naming another episode is a hard conflict.
    if (!explicit.includes(ctx.episode)) return null;
    verified = true;
  } else {
    looseMatch = loose.includes(ctx.episode);
  }

  const channel = cleanText(video.channel || '', 90);
  const official = officialSignal(channel);

  let score = verified ? 10 : looseMatch ? 5 : 0;
  if (seasonFound === ctx.season) score += 4;
  if (official) score += 6;
  if (duration >= 600 && duration <= 4800) score += 2;
  if (norm(rawTitle).startsWith(norm(ctx.item.ar).split(' ').slice(0, 2).join(' '))) score += 1;
  if (/(?:\bhd\b|\bfhd\b|\b4k\b|جودة عالية|كاملة|كامل)/i.test(rawTitle)) score += 1;

  return { verified, looseMatch, score, duration, title: cleanText(rawTitle, 200), official, channel };
}

function rank(videos, ctx) {
  const seen = new Set();
  const ranked = [];
  for (const video of videos) {
    if (!video || !video.id || seen.has(video.id)) continue;
    seen.add(video.id);
    const scored = scoreCandidate(video, ctx);
    if (!scored) continue;
    ranked.push({ ...video, ...scored });
  }
  ranked.sort(
    (a, b) =>
      Number(b.verified) - Number(a.verified) ||
      Number(b.official) - Number(a.official) ||
      b.score - a.score ||
      (b.duration || 0) - (a.duration || 0)
  );
  return ranked;
}

function buildQueries(item, season, episode) {
  const ar = cleanText(item.ar, 80);
  const queries = [];
  queries.push(season > 1 ? `${ar} الموسم ${season} الحلقة ${episode}` : `${ar} الحلقة ${episode}`);
  if (season > 1) queries.push(`${ar} الجزء ${season} الحلقة ${episode}`);
  if (season > 1) queries.push(`${ar} الحلقة ${episode}`);
  if (item.en && item.en !== item.ar) queries.push(`${item.en} episode ${episode}`);
  return [...new Set(queries)];
}

function buildArchiveQueries(item, episode) {
  const ar = cleanText(item.ar, 80).replace(/"/g, '');
  const queries = [`title:("${ar}")`];
  if (item.en && item.en !== item.ar) queries.push(`title:("${cleanText(item.en, 80).replace(/"/g, '')}")`);
  return [...new Set(queries)];
}

function candidateKey(candidate) {
  if (!candidate || typeof candidate !== 'object') return '';
  return String(
    candidate.id || candidate.identifier || candidate.url || candidate.fileName || candidate.title || ''
  );
}

async function collect(providerSearch, queries, ctx, minVerified, mapVideo, onUpdate) {
  // Query providers concurrently and publish candidates as each query settles.
  // Waiting on Promise.all would let one hanging query discard already-found sources.
  const pool = [];
  const seen = new Set();

  const addList = (list) => {
    let changed = false;
    for (const raw of Array.isArray(list) ? list : []) {
      const video = mapVideo ? mapVideo(raw) : raw;
      const key = candidateKey(video);
      if (key) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      pool.push(video);
      changed = true;
    }
    if (changed && onUpdate) onUpdate(rank(pool, ctx));
  };

  const runQuery = async (query) => {
    let ok = true;
    const list = await providerSearch(query).catch(() => {
      ok = false;
      return [];
    });
    addList(list);
    return ok;
  };
  const ordered = queries.filter(Boolean);
  if (!ordered.length) return [];
  // Run the primary Arabic query first. Only fall back to secondary title queries when
  // it succeeded but produced no valid match, avoiding both extra provider requests and
  // doubling the wait when a provider is throttled or timing out.
  const primaryOk = await runQuery(ordered[0]);
  if (ordered.length > 1 && primaryOk && rank(pool, ctx).length === 0) {
    await Promise.all(ordered.slice(1).map(runQuery));
  }
  return rank(pool, ctx);
}

/* --------------------------------------------------------- Internet Archive */

function parseArchiveDuration(length) {
  if (length == null) return 0;
  const s = String(length).trim();
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(Number(s));
  if (s.includes(':')) return parseDuration(s);
  const m = s.match(/(\d+(?:\.\d+)?)/);
  return m ? Math.round(Number(m[1])) : 0;
}

function fileSizeOf(size) {
  const n = Number(String(size || '').replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function archiveDownloadUrl(identifier, fileName) {
  const parts = String(fileName)
    .split('/')
    .map((p) => encodeURIComponent(p));
  return `https://archive.org/download/${encodeURIComponent(identifier)}/${parts.join('/')}`;
}

async function collectArchive(queries, ctx) {
  const candidates = [];
  for (const query of queries) {
    const docs = await internetArchiveSearch(query, 30).catch(() => []);
    const names = [ctx.item.ar, ctx.item.en, ...(ctx.item.altTitles || [])].filter(Boolean);
    const matched = docs.filter((d) => names.some((name) => matchesSeries(norm(d.title), name))).slice(0, 4);
    const metas = await Promise.all(
      matched.map(async (doc) => ({
        doc,
        meta: await internetArchiveMetadata(doc.identifier).catch(() => null),
      }))
    );
    for (const { doc, meta } of metas) {
      if (!meta || !Array.isArray(meta.files)) continue;
      const creatorRaw = meta.metadata?.creator || meta.metadata?.publisher || '';
      const creator = cleanText(Array.isArray(creatorRaw) ? creatorRaw[0] : creatorRaw, 90);
      const bestByDoc = [];
      for (const file of meta.files) {
        const fileName = String(file?.name || '');
        if (!/\.(mp4|m4v)$/i.test(fileName)) continue;
        if (file.private === 'true') continue;
        const size = fileSizeOf(file.size);
        if (size && (size < 2 * 1024 * 1024 || size > 8 * 1024 * 1024 * 1024)) continue;
        const duration = parseArchiveDuration(file.length);
        if (duration && (duration < MIN_DURATION || duration > MAX_DURATION)) continue;

        // Score against document title + file title + cleaned file name (season packs carry the
        // episode number in the file name while single-episode items carry it in the doc title).
        // Validate item title and file name separately so a mislabelled archive item
        // (doc title says episode 20 but the file says episode 5) is rejected as ambiguous.
        const scored = scoreCandidate({ title: doc.title, channel: creator, duration }, ctx);
        if (!scored) continue;
        const cleanFileName = fileName.replace(/[_.\-]+/g, ' ').replace(/\(\d+kb\)/gi, ' ');
        const fileText = `${file.title || ''} ${cleanFileName}`;
        const fileSeason = findSeasonNumber(fileText);
        if (fileSeason && fileSeason !== ctx.season) continue;
        const fileEp = findEpisodeNumbers(fileText);
        if (fileEp.explicit.length && !fileEp.explicit.includes(ctx.episode)) continue;
        const fileExplicitMatch = fileEp.explicit.includes(ctx.episode);
        const fileLooseMatch = fileEp.loose.includes(ctx.episode);
        const verified = scored.verified || fileExplicitMatch;
        if (!verified && !scored.looseMatch && !fileLooseMatch) continue;
        const displayTitle = file.title && file.title !== doc.title ? `${doc.title} — ${file.title}` : doc.title;

        bestByDoc.push({
          id: `${doc.identifier}:${fileName}`,
          identifier: doc.identifier,
          fileName,
          url: archiveDownloadUrl(doc.identifier, fileName),
          displayTitle,
          duration: scored.duration,
          verified,
          score: scored.score + (fileExplicitMatch ? 4 : 0) + (file.source === 'original' ? 1 : 0),
          official: scored.official,
          channel: scored.channel,
          size,
        });
      }
      // One best file per archive item (derivatives of the same episode are usually duplicates).
      bestByDoc.sort(
        (a, b) =>
          Number(b.verified) - Number(a.verified) || b.score - a.score || (b.size || 0) - (a.size || 0)
      );
      if (bestByDoc[0]) candidates.push(bestByDoc[0]);
    }
    if (candidates.filter((c) => c.verified).length >= 2) break;
  }
  candidates.sort(
    (a, b) =>
      Number(b.verified) - Number(a.verified) ||
      Number(b.official) - Number(a.official) ||
      b.score - a.score
  );
  return candidates;
}

/* ----------------------------------------------------------- Provider resolve */

async function resolveDailymotion(video, ctx) {
  let meta = null;
  try {
    meta = await dailymotionVideo(video.id);
  } catch {
    meta = null;
  }
  const targets = [];
  if (meta?.hls) targets.push({ url: meta.hls, kind: 'hls' });
  if (meta?.mp4) targets.push({ url: meta.mp4, kind: 'mp4' });

  let picked = null;
  for (const target of targets) {
    const health =
      target.kind === 'hls' ? await probeDailymotionHls(target.url) : await probeDirectVideo(target.url);
    if (health.ok) {
      picked = { ...target, health };
      break;
    }
  }
  if (!picked) return null;

  const duration = video.duration || meta?.duration || 0;
  const behaviorHints = {
    notWebReady: false,
    bingeGroup: bingeGroup('dailymotion', ctx.item.id, ctx.season),
    filename: safeFilename(ctx.item, ctx.season, ctx.episode, picked.kind === 'hls' ? 'm3u8' : 'mp4'),
  };
  if (picked.kind === 'hls' && picked.health.requiresHeaders) {
    behaviorHints.notWebReady = true;
    behaviorHints.proxyHeaders = {
      request: { Referer: 'https://www.dailymotion.com/', Origin: 'https://www.dailymotion.com' },
    };
  }

  return {
    name: 'Dailymotion',
    provider: 'dailymotion',
    title: `${video.title} • ${formatDuration(duration)}`,
    url: picked.url,
    embedUrl: `https://www.dailymotion.com/embed/video/${video.id}`,
    directUrl: picked.url,
    watchUrl: video.url || `https://www.dailymotion.com/video/${video.id}`,
    verified: video.verified,
    official: video.official,
    score: video.score,
    duration,
    behaviorHints,
    description: descriptionFor('Dailymotion', video),
  };
}

async function resolveYoutube(video, ctx) {
  const health = await probeYouTube(video.id);
  if (!health.ok) return null;
  const duration = video.duration || parseDuration(video.lengthText || '') || 0;
  return {
    name: 'YouTube',
    provider: 'youtube',
    title: `${video.title}${video.lengthText ? ` • ${video.lengthText}` : ''}${video.channel ? ` • ${video.channel}` : ''}`,
    ytId: video.id,
    embedUrl: `https://www.youtube.com/embed/${video.id}`,
    directUrl: `https://www.youtube.com/watch?v=${video.id}`,
    watchUrl: `https://www.youtube.com/watch?v=${video.id}`,
    verified: video.verified,
    official: video.official,
    score: video.score,
    duration,
    behaviorHints: { bingeGroup: bingeGroup('youtube', ctx.item.id, ctx.season) },
    description: descriptionFor('YouTube', video),
  };
}

async function resolveArchive(video, ctx) {
  const health = await probeDirectVideo(video.url);
  if (!health.ok) return null;
  return {
    name: 'Internet Archive',
    provider: 'internetarchive',
    title: `${cleanText(video.displayTitle, 140)} • ${formatDuration(video.duration)}`,
    url: video.url,
    embedUrl: `https://archive.org/embed/${encodeURIComponent(video.identifier)}`,
    directUrl: video.url,
    watchUrl: `https://archive.org/details/${encodeURIComponent(video.identifier)}`,
    verified: video.verified,
    official: video.official,
    score: video.score,
    duration: video.duration,
    behaviorHints: {
      notWebReady: false,
      bingeGroup: bingeGroup('internetarchive', ctx.item.id, ctx.season),
      filename: safeFilename(ctx.item, ctx.season, ctx.episode, 'mp4'),
    },
    description: descriptionFor('Internet Archive', video),
  };
}

/* ------------------------------------------------------------------ Main */

function streamKey(stream) {
  if (!stream) return '';
  if (stream.url) return stream.url;
  if (stream.ytId) return `yt:${stream.ytId}`;
  if (stream.infoHash) {
    return `torrent:${stream.infoHash}:${Number.isInteger(stream.fileIdx) ? stream.fileIdx : 'auto'}`;
  }
  return '';
}

function sortStreams(streams) {
  return streams.sort(
    (a, b) =>
      Number(b.verified) - Number(a.verified) ||
      Number(b.official) - Number(a.official) ||
      (b.score || 0) - (a.score || 0) ||
      (b.duration || 0) - (a.duration || 0)
  );
}

function pickCandidates(provider, ranked) {
  const verified = ranked.filter((c) => c.verified).slice(0, PROVIDER_LIMITS[provider]);
  const fallback = ranked.filter((c) => !c.verified).slice(0, FALLBACK_LIMITS[provider]);
  return verified.length ? verified : fallback;
}

async function resolveUncached(item, season, episode) {
  const ctx = { item, season, episode };
  const queries = buildQueries(item, season, episode);
  const archiveQueries = buildArchiveQueries(item, episode);

  return new Promise((resolve) => {
    const streams = [];
    const seen = new Set();
    let pending = 0;
    let done = false;
    let graceTimer = null;
    let budgetTimer = null;

    const finish = () => {
      if (done) return;
      done = true;
      if (budgetTimer) clearTimeout(budgetTimer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve(sortStreams(streams));
    };

    const addStreams = (list) => {
      if (done) return;
      for (const stream of Array.isArray(list) ? list : []) {
        const key = streamKey(stream);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        streams.push(stream);
      }
    };

    const checkIdle = () => {
      if (done) return;
      if (pending === 0) {
        finish();
        return;
      }
      // Return verified/partial sources quickly once at least one is available.
      if (streams.length > 0 && !graceTimer) {
        graceTimer = setTimeout(finish, STREAM_GRACE_MS);
      }
    };

    const run = (fn) => {
      pending += 1;
      Promise.resolve()
        .then(fn)
        .catch(() => {})
        .finally(() => {
          pending -= 1;
          checkIdle();
        });
    };

    const launched = {
      dailymotion: new Set(),
      youtube: new Set(),
      internetarchive: new Set(),
    };
    const launchCaps = {
      dailymotion: PROVIDER_LIMITS.dailymotion,
      youtube: PROVIDER_LIMITS.youtube,
      internetarchive: PROVIDER_LIMITS.internetarchive,
    };
    const launch = (provider, ranked, resolver) => {
      const used = launched[provider];
      const cap = launchCaps[provider] || PROVIDER_LIMITS[provider] || 2;
      for (const cand of pickCandidates(provider, ranked)) {
        if (used.size >= cap) break;
        const key = candidateKey(cand);
        if (!key || used.has(key)) continue;
        used.add(key);
        run(async () => {
          const stream = await resolver(cand, ctx);
          if (stream) addStreams([stream]);
        });
      }
    };

    budgetTimer = setTimeout(finish, STREAM_BUDGET_MS);

    run(async () => {
      await collect(
        (q) => dailymotionSearch(q, 30),
        queries.slice(0, 2),
        ctx,
        3,
        undefined,
        (partial) => launch('dailymotion', partial, resolveDailymotion)
      ).catch(() => []);
    });
    run(async () => {
      await collect(
        (q) => youtubeSearch(q, 24),
        queries.slice(0, 2),
        ctx,
        3,
        (v) => ({ ...v, duration: parseDuration(v.lengthText || '') || Number(v.duration) || 0 }),
        (partial) => launch('youtube', partial, resolveYoutube)
      ).catch(() => []);
    });
    run(async () => {
      const ranked = await collectArchive(archiveQueries, ctx).catch(() => []);
      launch('internetarchive', ranked, resolveArchive);
    });
    run(async () => {
      const list = await resolveTorrentStreams(item, season, episode).catch(() => []);
      addStreams(list);
    });
  });
}

export function resolveStreams(item, season, episode) {
  const key = `streams:${item.id}:${season}:${episode}`;
  return memo(key, STREAMS_TTL, async () => {
    const streams = await resolveUncached(item, season, episode);
    // Never cache an empty result: a transient provider timeout must not blank out an episode.
    if (!streams.length) memoDelete(key);
    return streams;
  });
}

/** Convert a resolved stream record into a strict Stremio stream object. */
export function toStremioStream(stream) {
  if (!stream || typeof stream !== 'object') return null;
  const hasUrl = typeof stream.url === 'string' && /^https?:\/\//i.test(stream.url);
  const hasYtId = typeof stream.ytId === 'string' && stream.ytId.length > 0;
  const hasHash = /^[a-f0-9]{40}$/i.test(String(stream.infoHash || ''));
  if (!hasUrl && !hasYtId && !hasHash) return null;

  const name = cleanText(stream.name, 80) || 'Stream';
  const title = cleanText(stream.title, 300) || name;
  const out = { name, title };
  if (hasUrl) out.url = stream.url;
  if (hasYtId) out.ytId = stream.ytId;
  if (hasHash) {
    out.infoHash = stream.infoHash.toLowerCase();
    if (Number.isInteger(stream.fileIdx) && stream.fileIdx >= 0) out.fileIdx = stream.fileIdx;
  }
  if (stream.description) out.description = cleanText(stream.description, 300);
  if (stream.behaviorHints && Object.keys(stream.behaviorHints).length) {
    const hints = {};
    for (const key of ['bingeGroup', 'filename', 'notWebReady', 'proxyHeaders', 'videoSize', 'videoHash', 'requestTimeout']) {
      if (stream.behaviorHints[key] !== undefined) hints[key] = stream.behaviorHints[key];
    }
    if (Object.keys(hints).length) out.behaviorHints = hints;
  }
  return out;
}
