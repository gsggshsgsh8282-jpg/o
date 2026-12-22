#!/usr/bin/env node
// Builds data/library.json: a curated-by-country library of Arabic/Gulf TV series.
// Sources (both keyless):
//   * Wikidata SPARQL  -> Arabic titles, country of origin, publication date, sitelinks (notability)
//   * Cinemeta (Stremio metadata service) -> real IMDb id, poster, background, rating, genres, episodes
// Run with: npm run library

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cinemetaMeta } from '../lib/providers.mjs';
import { genresFromEnglish, genreLabel, COUNTRIES, COUNTRY_PRIORITY, countryLabel } from '../lib/genres.mjs';
import { norm } from '../lib/arabic.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const LIBRARY_PATH = path.join(DATA_DIR, 'library.json');
const WIKIDATA_CACHE = path.join(DATA_DIR, 'wikidata-rows.json');
const CURATED_PATH = path.join(DATA_DIR, 'curated.json');

const ISOS = COUNTRY_PRIORITY;
const CONCURRENCY = Number(process.env.BUILD_CONCURRENCY || 14);
const MAX_ITEMS = Number(process.env.BUILD_MAX_ITEMS || 900);

function log(...args) {
  console.log('[library]', ...args);
}

async function fetchWikidataRows() {
  const isoList = ISOS.map((iso) => `"${iso}"`).join(' ');
  const query = `
SELECT ?item ?imdb ?iso ?date ?arLabel ?enLabel ?arDesc ?sitelinks WHERE {
  ?item wdt:P345 ?imdb ; wdt:P495 ?country .
  ?country wdt:P297 ?iso .
  VALUES ?iso { ${isoList} }
  ?item wdt:P31/wdt:P279* wd:Q5398426 .
  ?item wikibase:sitelinks ?sitelinks .
  FILTER(?sitelinks >= 1)
  OPTIONAL { ?item wdt:P577 ?date }
  OPTIONAL { ?item rdfs:label ?arLabel . FILTER(LANG(?arLabel) = "ar") }
  OPTIONAL { ?item rdfs:label ?enLabel . FILTER(LANG(?enLabel) = "en") }
  OPTIONAL { ?item schema:description ?arDesc . FILTER(LANG(?arDesc) = "ar") }
}
LIMIT 2500`;

  let cached = null;
  try {
    const parsed = JSON.parse(await fs.readFile(WIKIDATA_CACHE, 'utf8'));
    if (Array.isArray(parsed) && parsed.length) cached = parsed;
  } catch {
    cached = null;
  }
  if (process.env.BUILD_OFFLINE === '1' || (cached && process.env.BUILD_REFRESH_WIKIDATA !== '1')) {
    if (!cached) throw new Error('No cached wikidata rows for offline build');
    log(`using cached wikidata rows (${cached.length})`);
    return cached;
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch('https://query.wikidata.org/sparql', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/sparql-results+json',
          'User-Agent': 'AppJet-Arabic-Series-Addon/1.0 (library build)',
        },
        body: new URLSearchParams({ query }),
        signal: AbortSignal.timeout(120000),
      });
      if (!res.ok) throw new Error(`Wikidata HTTP ${res.status}`);
      const json = await res.json();
      const rows = (json?.results?.bindings || []).map((b) => ({
        imdb: b.imdb?.value,
        iso: b.iso?.value,
        date: b.date?.value || '',
        arLabel: b.arLabel?.value || '',
        enLabel: b.enLabel?.value || '',
        arDesc: b.arDesc?.value || '',
        sitelinks: Number(b.sitelinks?.value) || 0,
        item: b.item?.value || '',
      }));
      log(`wikidata rows: ${rows.length}`);
      if (rows.length) await fs.writeFile(WIKIDATA_CACHE, JSON.stringify(rows, null, 1));
      return rows;
    } catch (err) {
      lastErr = err;
      log(`wikidata attempt ${attempt} failed: ${err.message}`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  if (cached) {
    log(`falling back to cached wikidata rows (${cached.length})`);
    return cached;
  }
  throw lastErr;
}

function groupRows(rows) {
  const map = new Map();
  for (const row of rows) {
    if (!row.imdb || !/^tt\d+$/.test(row.imdb)) continue;
    const entry = map.get(row.imdb) || {
      imdb: row.imdb,
      isos: new Set(),
      date: '',
      arLabel: '',
      enLabel: '',
      arDesc: '',
      sitelinks: 0,
    };
    if (row.iso && COUNTRIES[row.iso]) entry.isos.add(row.iso);
    if (!entry.date && row.date) entry.date = row.date;
    if (!entry.arLabel && row.arLabel) entry.arLabel = row.arLabel;
    if (!entry.enLabel && row.enLabel) entry.enLabel = row.enLabel;
    if ((!entry.arDesc || row.arDesc.length > entry.arDesc.length) && row.arDesc) entry.arDesc = row.arDesc;
    entry.sitelinks = Math.max(entry.sitelinks, row.sitelinks);
    map.set(row.imdb, entry);
  }
  return [...map.values()];
}

async function loadCurated() {
  try {
    const list = JSON.parse(await fs.readFile(CURATED_PATH, 'utf8'));
    return list.map((c) => ({ ...c, keys: [c.ar, c.en].filter(Boolean).map((t) => norm(t)) }));
  } catch {
    return [];
  }
}

function parseReleaseInfo(releaseInfo = '') {
  const years = String(releaseInfo).match(/\d{4}/g) || [];
  const start = years[0] ? Number(years[0]) : null;
  const end = years[1] ? Number(years[1]) : null;
  return { start, end };
}

function upgradeImage(url = '', from, to) {
  return String(url).replace(from, to);
}

function buildDescription({ curated, wdDesc, countryAr, genresAr, year, endYear, seasons, episodes }) {
  const parts = [];
  const curatedText = curated?.descAr?.trim();
  if (curatedText) parts.push(curatedText);
  else if (wdDesc && wdDesc.length >= 26) parts.push(wdDesc.trim().replace(/[.。]$/, '') + '.');
  const typeText = genresAr.length ? ` من نوع ${genresAr.join(' و ')}` : '';
  const yearText = year ? (endYear && endYear !== year ? `، عُرض بين عامي ${year} و${endYear}` : `، عُرض عام ${year}`) : '';
  const seasonText = seasons ? `، ويتكوّن من ${seasons === 1 ? 'موسم واحد' : `${seasons} مواسم`}` : '';
  const episodeText = episodes ? `${seasonText ? ' بإجمالي' : '، وبإجمالي'} ${episodes} حلقة` : '';
  parts.push(`مسلسل ${countryAr}${typeText}${yearText}${seasonText}${episodeText}.`);
  return parts.join(' ');
}

function toItem(group, meta, curated) {
  const videos = Array.isArray(meta.videos) ? meta.videos : [];
  const seasonCounts = new Map();
  for (const v of videos) {
    const s = Number(v.season);
    if (!Number.isFinite(s) || s < 1) continue;
    seasonCounts.set(s, (seasonCounts.get(s) || 0) + 1);
  }
  const seasons = [...seasonCounts.keys()].sort((a, b) => a - b).map((s) => ({ season: s, episodes: seasonCounts.get(s) }));
  const episodes = seasons.reduce((acc, s) => acc + s.episodes, 0);

  const { start, end } = parseReleaseInfo(meta.releaseInfo);
  const wdYear = group.date ? Number(group.date.slice(0, 4)) : null;
  const year = start || wdYear || null;

  const country =
    COUNTRY_PRIORITY.find((iso) => group.isos.has(iso)) || [...group.isos][0] || null;
  const countries = COUNTRY_PRIORITY.filter((iso) => group.isos.has(iso));

  const genres = genresFromEnglish(meta.genres || []);
  if (curated?.genres?.length) {
    for (const g of curated.genres) if (!genres.includes(g)) genres.push(g);
  }
  if (!genres.length) genres.push('drama');
  const genresAr = genres.map(genreLabel);

  const rating = Number(parseFloat(meta.imdbRating)) || 0;
  const ar = (group.arLabel || curated?.ar || meta.originalName || meta.name || '').trim();
  const en = (group.enLabel || meta.name || '').trim();
  const poster = upgradeImage(meta.poster, '/poster/small/', '/poster/medium/');
  const background = upgradeImage(meta.background, '/background/medium/', '/background/large/');
  const logo = upgradeImage(meta.logo, '/logo/medium/', '/logo/large/');

  const popularity = Math.round(
    group.sitelinks * 12 + rating * 8 + Math.log10(episodes + 1) * 6 + (curated ? 120 : 0)
  );

  return {
    id: group.imdb,
    ar: ar || en,
    en: en || ar,
    year,
    endYear: end && end !== year ? end : null,
    country,
    countries,
    rating: rating || null,
    genres,
    genresAr,
    poster: poster || `https://images.metahub.space/poster/medium/${group.imdb}/img`,
    background: background || `https://images.metahub.space/background/large/${group.imdb}/img`,
    logo: logo || null,
    descAr: buildDescription({
      curated,
      wdDesc: group.arDesc,
      countryAr: country ? countryLabel(country) : 'عربي',
      genresAr,
      year,
      endYear: end && end !== year ? end : null,
      seasons: seasons.length,
      episodes,
    }),
    descEn: String(meta.description || '').trim(),
    seasons,
    episodes,
    videoCount: videos.length,
    sitelinks: group.sitelinks,
    popularity,
    featured: Boolean(curated),
  };
}

async function mapPool(items, concurrency, worker) {
  const results = [];
  let index = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      try {
        const out = await worker(items[current], current);
        if (out) results.push(out);
      } catch (err) {
        log(`skip ${items[current].imdb}: ${err.message}`);
      }
      if ((index % 50) === 0) log(`progress ${index}/${items.length} (kept ${results.length})`);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const rows = await fetchWikidataRows();
  const groups = groupRows(rows);
  const curatedList = await loadCurated();
  const curatedByKey = new Map();
  for (const c of curatedList) for (const key of c.keys) curatedByKey.set(key, c);

  log(`unique IMDb ids from wikidata: ${groups.length}`);

  const built = await mapPool(groups, CONCURRENCY, async (group) => {
    const meta = await cinemetaMeta(group.imdb, 24 * 60 * 60 * 1000);
    if (!meta || !Array.isArray(meta.videos) || !meta.videos.length) return null;
    const curated =
      curatedByKey.get(norm(group.arLabel)) ||
      curatedByKey.get(norm(group.enLabel)) ||
      curatedByKey.get(norm(meta.originalName || '')) ||
      curatedByKey.get(norm(meta.name || '')) ||
      null;
    return toItem(group, meta, curated);
  });

  built.sort((a, b) => b.popularity - a.popularity || (b.rating || 0) - (a.rating || 0));
  const items = built.slice(0, MAX_ITEMS);

  const byCountry = {};
  const byGenre = {};
  let totalEpisodes = 0;
  for (const item of items) {
    if (item.country) byCountry[item.country] = (byCountry[item.country] || 0) + 1;
    for (const g of item.genres) byGenre[g] = (byGenre[g] || 0) + 1;
    totalEpisodes += item.episodes;
  }

  const library = {
    generatedAt: new Date().toISOString(),
    stats: {
      total: items.length,
      totalEpisodes,
      countries: Object.keys(byCountry).length,
      byCountry,
      byGenre,
      withArabicTitle: items.filter((i) => /[\u0600-\u06FF]/.test(i.ar)).length,
      withRating: items.filter((i) => i.rating).length,
      withArabicDescription: items.filter((i) => /[\u0600-\u06FF]/.test(i.descAr)).length,
    },
    items,
  };

  await fs.writeFile(LIBRARY_PATH, JSON.stringify(library));
  log(`wrote ${items.length} series (${totalEpisodes} episodes) -> ${path.relative(ROOT, LIBRARY_PATH)}`);
  log('by country:', JSON.stringify(byCountry));
}

main().catch((err) => {
  console.error('[library] fatal', err);
  process.exit(1);
});
