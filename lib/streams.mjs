// Stream resolution: finds real, playable sources for a requested series episode.
// Providers: Dailymotion (direct signed HLS) and YouTube (ytId + external URL).

import {
  findEpisodeNumbers,
  findSeasonNumber,
  formatDuration,
  matchesSeries,
  norm,
} from './arabic.mjs';
import {
  dailymotionSearch,
  dailymotionVideo,
  memo,
  youtubeSearch,
} from './providers.mjs';

const MIN_DURATION = 420; // seconds — filters out clips, trailers and promos
const MAX_DURATION = 9000;

function scoreCandidate(video, { item, season, episode }) {
  const title = String(video.title || '');
  const hay = norm(title);
  const names = [item.ar, item.en].filter(Boolean);
  if (!names.some((name) => matchesSeries(hay, name))) return null;

  const duration = Number(video.duration) || 0;
  if (duration && (duration < MIN_DURATION || duration > MAX_DURATION)) return null;

  const { explicit, loose } = findEpisodeNumbers(title);
  const explicitMatch = explicit.includes(episode);
  const looseMatch = loose.includes(episode);
  if (!explicitMatch && !looseMatch) return { verified: false, score: 1, duration, title };

  let score = explicitMatch ? 10 : 5;
  const seasonFound = findSeasonNumber(title);
  if (season > 1) {
    if (seasonFound === season) score += 4;
    else if (seasonFound && seasonFound !== season) score -= 3;
  }
  if (duration >= 600 && duration <= 4800) score += 2;
  if (norm(title).startsWith(norm(item.ar).split(' ').slice(0, 2).join(' '))) score += 1;

  return { verified: true, score, duration, title };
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
  ranked.sort((a, b) => Number(b.verified) - Number(a.verified) || b.score - a.score || (b.duration || 0) - (a.duration || 0));
  return ranked;
}

function buildQueries(item, season, episode) {
  const ar = item.ar;
  const queries = [];
  queries.push(season > 1 ? `${ar} الموسم ${season} الحلقة ${episode}` : `${ar} الحلقة ${episode}`);
  if (season > 1) queries.push(`${ar} الحلقة ${episode}`);
  if (item.en && item.en !== item.ar) queries.push(`${item.en} episode ${episode}`);
  return [...new Set(queries)];
}

async function collect(providerSearch, queries, ctx, minVerified = 2) {
  const pool = [];
  for (const query of queries) {
    const list = await providerSearch(query).catch(() => []);
    for (const video of list) pool.push(video);
    const ranked = rank(pool, ctx);
    if (ranked.filter((v) => v.verified).length >= minVerified) break;
  }
  return rank(pool, ctx);
}

async function resolveUncached(item, season, episode) {
  const ctx = { item, season, episode };
  const queries = buildQueries(item, season, episode);

  const [dailymotion, youtube] = await Promise.all([
    collect((q) => dailymotionSearch(q, 30), queries, ctx, 3).catch(() => []),
    collect((q) => youtubeSearch(q, 24), queries, ctx, 3).catch(() => []),
  ]);

  const picks = [
    ...dailymotion.filter((v) => v.verified).slice(0, 3),
    ...youtube.filter((v) => v.verified).slice(0, 4),
  ];
  if (!picks.length) {
    picks.push(...dailymotion.slice(0, 2), ...youtube.slice(0, 3));
  }

  const dmPicks = picks.filter((p) => p.__provider === 'dailymotion' || !p.videoId);
  const ytPicks = picks.filter((p) => p.videoId);
  void dmPicks; // provider is tagged below via normalised records

  const streams = [];
  const dmList = dailymotion.filter((v) => picks.some((p) => p.id === v.id)).slice(0, 3);
  const ytList = youtube.filter((v) => picks.some((p) => p.id === v.id)).slice(0, 4);

  const resolvedDm = await Promise.all(
    dmList.map(async (video) => {
      let meta = null;
      try {
        meta = await dailymotionVideo(video.id);
      } catch {
        meta = null;
      }
      const url = meta?.hls || meta?.mp4;
      if (!url) return null;
      const duration = video.duration || meta?.duration || 0;
      return {
        name: 'Dailymotion',
        title: `${video.title} • ${formatDuration(duration)}`,
        url,
        provider: 'dailymotion',
        verified: video.verified,
        embedUrl: `https://www.dailymotion.com/embed/video/${video.id}?autoplay=1`,
        directUrl: url,
        watchUrl: video.url || `https://www.dailymotion.com/video/${video.id}`,
        behaviorHints: {
          notWebReady: false,
          proxyHeaders: {
            request: {
              Referer: 'https://www.dailymotion.com/',
              Origin: 'https://www.dailymotion.com',
            },
          },
        },
        description: video.verified
          ? 'الحلقة مطابقة لعنوان العمل ورقم الحلقة'
          : 'نتيجة بحث عامة عن العمل (لم يتم التأكد من رقم الحلقة)',
      };
    })
  );
  for (const stream of resolvedDm) if (stream) streams.push(stream);

  for (const video of ytList) {
    const duration = video.duration || 0;
    streams.push({
      name: 'YouTube',
      title: `${video.title}${video.lengthText ? ` • ${video.lengthText}` : ''}${video.channel ? ` • ${video.channel}` : ''}`,
      ytId: video.id,
      provider: 'youtube',
      verified: video.verified,
      embedUrl: `https://www.youtube.com/embed/${video.id}`,
      directUrl: `https://www.youtube.com/watch?v=${video.id}`,
      watchUrl: `https://www.youtube.com/watch?v=${video.id}`,
      behaviorHints: {},
      description: video.verified
        ? 'الحلقة مطابقة لعنوان العمل ورقم الحلقة'
        : 'نتيجة بحث عامة عن العمل (لم يتم التأكد من رقم الحلقة)',
    });
  }

  // Verified sources first, keeping provider diversity.
  streams.sort((a, b) => Number(b.verified) - Number(a.verified));
  return streams;
}

export function resolveStreams(item, season, episode) {
  const key = `streams:${item.id}:${season}:${episode}`;
  return memo(key, 4 * 60 * 1000, () => resolveUncached(item, season, episode));
}

/** Convert a resolved stream record into a strict Stremio stream object. */
export function toStremioStream(stream) {
  const out = { name: stream.name, title: stream.title };
  if (stream.url) out.url = stream.url;
  if (stream.ytId) out.ytId = stream.ytId;
  if (stream.behaviorHints && Object.keys(stream.behaviorHints).length) out.behaviorHints = stream.behaviorHints;
  out.description = stream.description;
  return out;
}
