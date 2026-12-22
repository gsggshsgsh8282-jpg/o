// Stremio addon + web app server for Arabic & Gulf TV series.
// Serves: Stremio protocol (manifest/catalog/meta/stream/subtitles), REST API for the UI, static UI.

import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildMeta,
  catalogs,
  catalogMetaList,
  getItem,
  listCatalog,
  preferredSort,
  searchItems,
  stats,
  toCard,
  toPreview,
  totalEpisodes,
} from './lib/library.mjs';
import { resolveStreams, toStremioStream } from './lib/streams.mjs';
import { resolveSubtitles } from './lib/subtitles.mjs';
import { healthStats } from './lib/health.mjs';
import { getTorrentProviderSummary } from './lib/torrent-providers.mjs';
import {
  getAutoRefreshStatus,
  refreshNow,
  startAutoRefresh,
  trackEpisode,
  trackItem,
} from './lib/refresh.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

function addonBase(req) {
  const envBase = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  return envBase || `${req.protocol}://${req.get('host')}`;
}

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
  console.error('[error]', req.originalUrl, err?.message || err);
  if (!res.headersSent) res.status(500).json({ err: 'internal_error' });
});

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  next();
});

/* ------------------------------------------------------------------ manifest */

const MANIFEST_EXTRAS = [
  { name: 'search', isRequired: false },
  { name: 'skip', isRequired: false },
  { name: 'sort', isRequired: false },
];

app.get('/manifest.json', (req, res) => {
  const base = addonBase(req);
  const manifest = {
    id: 'org.appjet.arabic-series',
    version: '1.3.0',
    name: 'المسلسلات العربية والخليجية',
    description:
      'مكتبة كبيرة من المسلسلات العربية والخليجية: سعودي، كويتي، إماراتي، مصري، سوري، لبناني وغيرها. تصنيفات حسب الدولة والنوع وسنة الإنتاج والشهرة، بحث بالعربية والإنجليزية، وروابط بث تعمل مع ترجمة عربية عند توفرها.',
    logo: `${base}/logo.png`,
    backgroundImage: `${base}/background.jpg`,
    types: ['series'],
    idPrefixes: ['tt'],
    resources: ['catalog', 'meta', 'stream', 'subtitles'],
    catalogs: [
      ...catalogs.slice(0, 30).map((c) => ({
        type: 'series',
        id: c.id,
        name: c.name,
        extra: MANIFEST_EXTRAS,
      })),
      {
        type: 'series',
        id: 'arabic_search',
        name: 'بحث في المسلسلات العربية',
        extra: [{ name: 'search', isRequired: true }],
      },
    ],
    behaviorHints: { adult: false },
  };
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(manifest);
});

/* -------------------------------------------------------- Stremio: catalog(s) */

function parseExtras(pathParam, query) {
  const segments = String(pathParam || '').split('/');
  const id = decodeURIComponent(segments[0] || '');
  const extras = {};
  for (const seg of segments.slice(1)) {
    const eq = seg.indexOf('=');
    if (eq > 0) extras[decodeURIComponent(seg.slice(0, eq))] = decodeURIComponent(seg.slice(eq + 1));
  }
  for (const key of ['search', 'skip', 'sort', 'genre']) {
    if (typeof query[key] === 'string' && !extras[key]) extras[key] = query[key];
  }
  return { id, extras };
}

app.get(
  /^\/catalog\/series\/(.+)\.json$/,
  wrap(async (req, res) => {
    const { id, extras } = parseExtras(req.params[0], req.query);
    const search = String(extras.search || '').trim();
    const skip = Math.max(0, parseInt(extras.skip, 10) || 0);
    if (id === 'arabic_search' && !search) {
      res.json({ metas: [], cacheMaxAge: 3600 });
      return;
    }
    const sort = extras.sort || (search ? 'popular' : preferredSort(id));
    const { items } = listCatalog({ catalogId: id, search, sort, skip, limit: 100 });
    res.json({ metas: items.map(toPreview), cacheMaxAge: 3600 });
  })
);

/* ------------------------------------------------------------ Stremio: meta */

app.get(
  /^\/meta\/series\/(tt\d+)\.json$/,
  wrap(async (req, res) => {
    const meta = await buildMeta(req.params[0]);
    if (!meta) {
      res.status(404).json({ meta: null });
      return;
    }
    trackItem(req.params[0]);
    res.setHeader('Cache-Control', 'public, max-age=600');
    res.json({ meta, cacheMaxAge: 3600 });
  })
);

/* ---------------------------------------------------------- Stremio: stream */

function parseEpisodeId(raw) {
  let decoded = String(raw || '');
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    /* keep raw path segment if it contains a stray percent sign */
  }
  const parts = decoded.split(':');
  const id = String(parts[0] || '').trim();
  return {
    id,
    season: Math.max(1, parseInt(parts[1], 10) || 1),
    episode: Math.max(1, parseInt(parts[2], 10) || 1),
  };
}

app.get(
  /^\/stream\/series\/(.+)\.json$/,
  wrap(async (req, res) => {
    const { id, season, episode } = parseEpisodeId(req.params[0]);
    const item = getItem(id);
    if (!item || !/^tt\d+$/.test(id)) {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ streams: [], cacheMaxAge: 0 });
      return;
    }
    trackItem(item.id);
    trackEpisode(item.id, season, episode);
    const streams = await resolveStreams(item, season, episode).catch(() => []);
    const stremioStreams = streams.map(toStremioStream).filter(Boolean);
    if (!stremioStreams.length) {
      // Do not let Stremio cache a transient empty lookup; retry should refresh sources.
      res.setHeader('Cache-Control', 'no-store');
      res.json({ streams: [], cacheMaxAge: 0 });
      return;
    }
    res.setHeader('Cache-Control', 'public, max-age=120');
    res.json({ streams: stremioStreams, cacheMaxAge: 120 });
  })
);

/* ------------------------------------------------------- Stremio: subtitles */

app.get(
  /^\/subtitles\/series\/(.+)\.json$/,
  wrap(async (req, res) => {
    const { id, season, episode } = parseEpisodeId(req.params[0]);
    if (!getItem(id)) {
      res.json({ subtitles: [], cacheMaxAge: 900 });
      return;
    }
    const subtitles = await resolveSubtitles(`${id}:${season}:${episode}`).catch(() => []);
    res.json({ subtitles, cacheMaxAge: 1800 });
  })
);

/* ------------------------------------------------------------- UI/API layer */

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    series: stats.total,
    episodes: totalEpisodes(),
    catalogs: catalogs.length,
    providers: ['dailymotion', 'youtube', 'internetarchive'],
    torrentProviders: getTorrentProviderSummary(),
    autoRefreshEnabled: getAutoRefreshStatus().enabled,
  });
});

app.get('/api/config', (req, res) => {
  const base = addonBase(req);
  res.json({
    addonUrl: base,
    manifestUrl: `${base}/manifest.json`,
    installUrl: `${base.replace(/^https?:\/\//, 'stremio://')}/manifest.json`,
    stremioWebUrl: `https://web.stremio.com/#/addons?addon=${encodeURIComponent(`${base}/manifest.json`)}`,
    stats: {
      series: stats.total,
      episodes: totalEpisodes(),
      countries: stats.countries,
      byCountry: stats.byCountry || {},
      byGenre: stats.byGenre || {},
    },
    generatedAt: new Date().toISOString(),
    catalogs: catalogMetaList(),
    streaming: {
      providers: [
        { id: 'dailymotion', name: 'Dailymotion', type: 'HLS / MP4' },
        { id: 'youtube', name: 'YouTube', type: 'Stremio ytId' },
        { id: 'internetarchive', name: 'Internet Archive', type: 'MP4' },
      ],
      livenessChecks: true,
      torrent: getTorrentProviderSummary(),
      autoRefresh: getAutoRefreshStatus(),
      health: healthStats(),
    },
  });
});

app.get('/api/torrent/providers', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(getTorrentProviderSummary());
});

app.get(
  '/api/catalog/:id',
  wrap(async (req, res) => {
    const search = String(req.query.search || '').trim();
    const sort = String(req.query.sort || '').trim();
    const skip = Math.max(0, parseInt(req.query.skip, 10) || 0);
    const limit = Math.min(60, Math.max(1, parseInt(req.query.limit, 10) || 24));
    const { items, total } = listCatalog({
      catalogId: req.params.id,
      search,
      sort: sort || (search ? 'popular' : preferredSort(req.params.id)),
      skip,
      limit,
    });
    res.json({ total, skip, limit, items: items.map(toCard) });
  })
);

app.get('/api/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = Math.min(60, Math.max(1, parseInt(req.query.limit, 10) || 30));
  const list = searchItems(q, { limit });
  res.json({ total: list.length, items: list.map(toCard) });
});

app.get(
  '/api/meta/:id',
  wrap(async (req, res) => {
    const meta = await buildMeta(req.params.id);
    if (!meta) {
      res.status(404).json({ err: 'not_found' });
      return;
    }
    const item = getItem(req.params.id);
    res.json({ card: toCard(item), meta });
  })
);

app.get(
  '/api/streams/:id/:season/:episode',
  wrap(async (req, res) => {
    const item = getItem(req.params.id);
    if (!item) {
      res.status(404).json({ err: 'not_found', streams: [] });
      return;
    }
    const season = Math.max(1, parseInt(req.params.season, 10) || 1);
    const episode = Math.max(1, parseInt(req.params.episode, 10) || 1);
    trackItem(item.id);
    trackEpisode(item.id, season, episode);
    const [streams, subtitles] = await Promise.all([
      resolveStreams(item, season, episode).catch(() => []),
      resolveSubtitles(`${item.id}:${season}:${episode}`).catch(() => []),
    ]);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ season, episode, streams, subtitles });
  })
);

app.get('/api/refresh/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(getAutoRefreshStatus());
});

app.post('/api/refresh', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  refreshNow({ reason: 'manual' }).then((result) => {
    res.json({ ...result, status: getAutoRefreshStatus() });
  });
});

app.get('/api/subtitles/:id/:season/:episode', (req, res) => {
  const season = Math.max(1, parseInt(req.params.season, 10) || 1);
  const episode = Math.max(1, parseInt(req.params.episode, 10) || 1);
  resolveSubtitles(`${req.params.id}:${season}:${episode}`)
    .then((subtitles) => res.json({ subtitles }))
    .catch(() => res.json({ subtitles: [] }));
});

/* ------------------------------------------------------------------- assets */

app.use(express.static(path.join(ROOT, 'public'), { maxAge: '600000', extensions: ['html'] }));

app.use((req, res) => {
  res.status(404).json({ err: 'not_found', path: req.path });
});

app.listen(PORT, HOST, () => {
  startAutoRefresh();
  console.log(
    `[server] Arabic series addon on http://${HOST}:${PORT} — ${stats.total} series, ${totalEpisodes()} episodes, ${catalogs.length} catalogs`
  );
});
