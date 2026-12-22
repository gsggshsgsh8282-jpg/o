#!/usr/bin/env node
// End-to-end addon check. Starts the real server on a scratch port and exercises the
// Stremio protocol (manifest, catalog, search, meta, stream, subtitles) plus the UI API.
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.VERIFY_PORT || 4791);
const BASE = `http://127.0.0.1:${PORT}`;
const FIXTURE_PORT = Number(process.env.VERIFY_FIXTURE_PORT || PORT + 1);
const checks = [];
let failed = 0;

function check(name, cond, detail = '') {
  checks.push({ name, ok: !!cond, detail });
  if (!cond) failed += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ` — ${detail}`}`);
}

async function getJson(url, timeout = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

const hash = (c) => c.repeat(40);
const jsonFixture = {
  results: [
    { title: 'باب الحارة S01E01 1080p WEB-DL x264', infoHash: hash('a'), fileIdx: 0, filename: 'Bab.Al.Hara.S01E01.1080p.WEB-DL.x264.mp4', sizeBytes: 2147483648, seeders: 140, leechers: 18, language: 'ar', source: 'WEB-DL' },
    { title: 'باب الحارة S01E01 720p HDTV', infoHash: hash('b'), fileIdx: 0, filename: 'Bab.Al.Hara.S01E01.720p.HDTV.mp4', sizeBytes: 943718400, seeders: 55, leechers: 9, language: 'ar' },
    { title: 'باب الحارة S01E01 480p SD', infoHash: hash('c'), fileIdx: 0, filename: 'Bab.Al.Hara.S01E01.480p.SD.mp4', sizeBytes: 524288000, seeders: 7, leechers: 2, language: 'ar' },
    { title: 'باب الحارة S01E02 1080p WEB-DL', infoHash: hash('f'), fileIdx: 0, filename: 'Bab.Al.Hara.S01E02.1080p.WEB-DL.mp4', sizeBytes: 2147483000, seeders: 999, leechers: 30, language: 'ar' },
  ],
};
const torznabFixture = `<?xml version="1.0" encoding="UTF-8"?><rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>
<item><title>باب الحارة S01E01 2160p WEB-DL Arabic</title><link>magnet:?xt=urn:btih:${hash('d')}&amp;dn=Bab.Al.Hara.S01E01.2160p.WEB-DL.mkv</link><enclosure url="magnet:?xt=urn:btih:${hash('d')}" length="6442450944" type="application/x-bittorrent"/><torznab:attr name="infohash" value="${hash('d')}"/><torznab:attr name="seeders" value="95"/><torznab:attr name="peers" value="12"/><torznab:attr name="fileidx" value="0"/><torznab:attr name="filename" value="Bab.Al.Hara.S01E01.2160p.WEB-DL.Arabic.mkv"/><torznab:attr name="language" value="ar"/></item>
<item><title>باب الحارة S01E01 1080p WEB-DL Arabic</title><link>magnet:?xt=urn:btih:${hash('e')}</link><torznab:attr name="infohash" value="${hash('e')}"/><torznab:attr name="seeders" value="80"/><torznab:attr name="peers" value="10"/><torznab:attr name="size" value="3221225472"/><torznab:attr name="fileidx" value="0"/><torznab:attr name="filename" value="Bab.Al.Hara.S01E01.1080p.WEB-DL.Arabic.mkv"/><torznab:attr name="language" value="ar"/></item>
<item><title>باب الحارة S01E03 1080p WEB-DL Arabic</title><link>magnet:?xt=urn:btih:${hash('9')}</link><torznab:attr name="infohash" value="${hash('9')}"/><torznab:attr name="seeders" value="500"/><torznab:attr name="fileidx" value="0"/><torznab:attr name="filename" value="Bab.Al.Hara.S01E03.1080p.WEB-DL.Arabic.mkv"/><torznab:attr name="language" value="ar"/></item>
</channel></rss>`;

const fixtureServer = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${FIXTURE_PORT}`);
  if (url.pathname === '/json/search') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(jsonFixture));
    return;
  }
  if (url.pathname === '/torznab/search') {
    res.writeHead(200, { 'Content-Type': 'application/rss+xml; charset=utf-8' });
    res.end(torznabFixture);
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
await new Promise((resolve) => fixtureServer.listen(FIXTURE_PORT, '0.0.0.0', resolve));

const fixtureProviders = [
  {
    id: 'fixture-json',
    name: 'Authorized JSON Fixture',
    type: 'json',
    baseUrl: `http://127.0.0.1:${FIXTURE_PORT}/json`,
    searchUrl: `http://127.0.0.1:${FIXTURE_PORT}/json/search?q={query}&s={season}&e={episode}`,
    resultsPath: 'results',
    timeoutMs: 3000,
    maxResults: 20,
    ttlMs: 1000,
    priority: 5,
  },
  {
    id: 'fixture-torznab',
    name: 'Authorized Torznab Fixture',
    type: 'torznab',
    baseUrl: `http://127.0.0.1:${FIXTURE_PORT}/torznab`,
    searchUrl: `http://127.0.0.1:${FIXTURE_PORT}/torznab/search?q={query}&s={season}&e={episode}`,
    timeoutMs: 3000,
    maxResults: 20,
    ttlMs: 1000,
    priority: 6,
  },
];

const child = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    TORRENT_PROVIDERS_JSON: JSON.stringify(fixtureProviders),
    TORRENT_ALLOW_INTERNAL: '1',
    AUTO_REFRESH: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d; });
child.stderr.on('data', (d) => { serverLog += d; });

async function waitReady() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await getJson(`${BASE}/health`, 1500);
      if (r.status === 200 && r.body?.ok) return true;
    } catch { /* not ready yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

try {
  const ready = await waitReady();
  check('server boots and /health responds', ready, serverLog.slice(-400));
  if (!ready) throw new Error('server did not start');

  const { body: manifest } = await getJson(`${BASE}/manifest.json`);
  for (const r of ['catalog', 'meta', 'stream', 'subtitles']) {
    check(`manifest exposes ${r} resource`, manifest.resources?.includes(r));
  }
  check('manifest has many catalogs', Array.isArray(manifest.catalogs) && manifest.catalogs.length >= 20, String(manifest.catalogs?.length));
  check('manifest declares series type', manifest.types?.includes('series'));
  check('manifest declares search catalog', manifest.catalogs?.some((c) => c.id === 'arabic_search' && c.extra?.some((e) => e.name === 'search')));

  const firstCatalog = manifest.catalogs.find((c) => c.id !== 'arabic_search');
  const { body: cat } = await getJson(`${BASE}/catalog/series/${firstCatalog.id}.json`);
  check(`catalog ${firstCatalog.id} returns metas`, Array.isArray(cat.metas) && cat.metas.length > 0, String(cat.metas?.length));
  const m0 = cat.metas?.[0] || {};
  check('catalog metas carry Arabic-friendly metadata', !!m0.name && !!m0.poster && !!m0.id, JSON.stringify(m0).slice(0, 200));

  const arSearch = await getJson(`${BASE}/catalog/series/arabic_search/search=${encodeURIComponent('باب الحارة')}.json`);
  check('Arabic search finds باب الحارة', arSearch.body.metas?.some((m) => m.id === 'tt1999065'), JSON.stringify(arSearch.body.metas?.slice(0, 3)));
  const enSearch = await getJson(`${BASE}/catalog/series/arabic_search/search=${encodeURIComponent('Bab Al Hara')}.json`);
  check('English search finds Bab Al Hara', enSearch.body.metas?.some((m) => m.id === 'tt1999065'), JSON.stringify(enSearch.body.metas?.slice(0, 3)));

  const { body: metaRes } = await getJson(`${BASE}/meta/series/tt1999065.json`);
  const meta = metaRes.meta;
  check('meta returns episode list', Array.isArray(meta?.videos) && meta.videos.length > 0, String(meta?.videos?.length));
  check('meta has Arabic description and poster', !!meta?.poster && typeof meta?.description === 'string' && meta.description.length > 10);
  const episodesToTest = (meta.videos || []).slice(0, 3);
  check(
    'metadata episode IDs match Stremio series:season:episode IDs exactly',
    episodesToTest.length >= 3 &&
      episodesToTest.every((v) => v.id === `${meta.id}:${v.season}:${v.episode}`),
    JSON.stringify(episodesToTest.map((v) => v.id))
  );

  const { body: streamRes } = await getJson(`${BASE}/stream/series/tt1999065:1:1.json`, 45000);
  const streams = streamRes.streams || [];
  check('stream endpoint returns playable sources', streams.length > 0, JSON.stringify(streamRes).slice(0, 300));
  check('every stream has a resolvable target', streams.every((s) => s.ytId || /^https?:\/\//.test(s.url || '') || /^[a-f0-9]{40}$/i.test(s.infoHash || '')), JSON.stringify(streams.slice(0, 2)));
  check('streams are linked to the requested season/episode', streams.every((s) => s.behaviorHints?.bingeGroup?.endsWith('-s1')), JSON.stringify(streams.slice(0, 2)));
  const torrentStreams = streams.filter((s) => s.infoHash);
  check('stream endpoint returns torrent sources from multiple providers', torrentStreams.length >= 5 && new Set(torrentStreams.map((s) => s.name)).size >= 2, JSON.stringify(torrentStreams.slice(0, 3)));
  check('torrent streams include infoHash and fileIdx', torrentStreams.every((s) => /^[a-f0-9]{40}$/i.test(s.infoHash || '') && Number.isInteger(s.fileIdx) && s.fileIdx >= 0), JSON.stringify(torrentStreams.slice(0, 2)));

  for (const video of episodesToTest) {
    const epUrl = `${BASE}/stream/series/${encodeURIComponent(video.id)}.json`;
    const epResult = await getJson(epUrl, 15000);
    const epStreams = epResult.body?.streams || [];
    check(
      `Stremio episode ${video.id} returns valid stream objects`,
      epResult.status === 200 &&
        Array.isArray(epResult.body?.streams) &&
        epStreams.length > 0 &&
        epStreams.every(
          (s) =>
            s &&
            typeof s.name === 'string' &&
            typeof s.title === 'string' &&
            ((typeof s.url === 'string' && /^https?:\/\//i.test(s.url)) ||
              (typeof s.ytId === 'string' && s.ytId.length > 0) ||
              /^[a-f0-9]{40}$/i.test(s.infoHash || ''))
        ),
      JSON.stringify(epResult.body).slice(0, 300)
    );
  }

  const { body: apiStreams } = await getJson(`${BASE}/api/streams/tt1999065/1/1`, 45000);
  const torrentApiStreams = (apiStreams.streams || []).filter((s) => s.sourceType === 'torrent');
  const qualities = new Set(torrentApiStreams.map((s) => s.quality));
  check('torrent results cover multiple qualities', ['480p', '720p', '1080p', '4K'].every((q) => qualities.has(q)), JSON.stringify([...qualities]));
  check('torrent results carry size, seeders and language metadata', torrentApiStreams.length >= 5 && torrentApiStreams.every((s) => s.sizeLabel && typeof s.seeders === 'number' && s.language), JSON.stringify(torrentApiStreams.slice(0, 2)));
  check('torrent results are filtered to the requested episode', torrentApiStreams.every((s) => !/S01E0?2|S01E0?3/i.test(`${s.title} ${s.filename || ''}`)), JSON.stringify(torrentApiStreams.map((s) => s.title)));
  check('torrent results prioritize more seeders', torrentApiStreams.every((s, i, arr) => i === 0 || (s.seeders ?? -1) <= (arr[i - 1].seeders ?? -1)), JSON.stringify(torrentApiStreams.map((s) => s.seeders)));
  check('torrent results include magnet links for configured providers', torrentApiStreams.every((s) => /^magnet:\?/i.test(s.magnetUrl || '') && (s.magnetUrl || '').toLowerCase().includes(s.infoHash.toLowerCase())), JSON.stringify(torrentApiStreams[0] || {}));

  const { body: torrentProviders } = await getJson(`${BASE}/api/torrent/providers`);
  check('configured torrent providers are reported ready', torrentProviders.configured === 2 && torrentProviders.ready === 2, JSON.stringify(torrentProviders));

  const { body: subsRes } = await getJson(`${BASE}/subtitles/series/tt1999065:1:1.json`, 30000);
  check('subtitles endpoint answers with a list', Array.isArray(subsRes.subtitles), JSON.stringify(subsRes).slice(0, 200));
  const arabicFirst = subsRes.subtitles?.slice(0, 3).every((s) => s.lang === 'ara') ?? true;
  check('Arabic subtitles are prioritised', arabicFirst, JSON.stringify(subsRes.subtitles?.slice(0, 3)));

  const { body: refreshStatus } = await getJson(`${BASE}/api/refresh/status`);
  // AUTO_REFRESH=0 keeps this fixture run independent of background scheduler timing.
  check('auto-refresh status endpoint responds', typeof refreshStatus.enabled === 'boolean', JSON.stringify(refreshStatus));

  const { body: cfg } = await getJson(`${BASE}/api/config`);
  check('/api/config returns install URL', typeof cfg.installUrl === 'string' && cfg.installUrl.startsWith('stremio://'));
  check('multiple streaming providers are declared', (cfg.streaming?.providers?.length || 0) >= 3, JSON.stringify(cfg.streaming?.providers));
  check('stream sources carry episode bingeGroup hints', streams.every((s) => s.behaviorHints?.bingeGroup?.endsWith('-s1')), JSON.stringify(streams.slice(0, 2)));
  check('library is large (>=150 series)', (cfg.stats?.series || 0) >= 150, String(cfg.stats?.series));
  check('library spans Gulf + Arab countries', Object.keys(cfg.stats?.byCountry || {}).length >= 8, JSON.stringify(cfg.stats?.byCountry));
} catch (err) {
  check('verification run completed', false, err?.message || String(err));
  if (serverLog) console.log('--- server log ---\n' + serverLog.slice(-1500));
} finally {
  child.kill('SIGTERM');
  await new Promise((resolve) => fixtureServer.close(resolve));
}

console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
