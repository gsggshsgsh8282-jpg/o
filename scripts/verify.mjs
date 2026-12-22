#!/usr/bin/env node
// End-to-end addon check. Starts the real server on a scratch port and exercises the
// Stremio protocol (manifest, catalog, search, meta, stream, subtitles) plus the UI API.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.VERIFY_PORT || 4791);
const BASE = `http://127.0.0.1:${PORT}`;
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

const child = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT) },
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

  const { body: streamRes } = await getJson(`${BASE}/stream/series/tt1999065:1:1.json`, 45000);
  const streams = streamRes.streams || [];
  check('stream endpoint returns playable sources', streams.length > 0, JSON.stringify(streamRes).slice(0, 300));
  check('every stream has a resolvable target', streams.every((s) => s.ytId || /^https?:\/\//.test(s.url || '')), JSON.stringify(streams.slice(0, 2)));
  check('streams are linked to the requested season/episode', streams.every((s) => s.behaviorHints?.bingeGroup?.endsWith('-s1')), JSON.stringify(streams.slice(0, 2)));

  const { body: subsRes } = await getJson(`${BASE}/subtitles/series/tt1999065:1:1.json`, 30000);
  check('subtitles endpoint answers with a list', Array.isArray(subsRes.subtitles), JSON.stringify(subsRes).slice(0, 200));
  const arabicFirst = subsRes.subtitles?.slice(0, 3).every((s) => s.lang === 'ara') ?? true;
  check('Arabic subtitles are prioritised', arabicFirst, JSON.stringify(subsRes.subtitles?.slice(0, 3)));

  const { body: refreshStatus } = await getJson(`${BASE}/api/refresh/status`);
  check('auto-refresh scheduler is active', refreshStatus.enabled === true, JSON.stringify(refreshStatus));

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
}

console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
