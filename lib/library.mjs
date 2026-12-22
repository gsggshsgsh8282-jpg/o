// In-memory library index: catalogs, search (Arabic + English) and Stremio meta construction.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { norm } from './arabic.mjs';
import { GULF_ISOS, countryLabel, genreLabel } from './genres.mjs';
import { cinemetaMeta } from './providers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIBRARY_PATH = path.join(ROOT, 'data', 'library.json');

function loadLibrary() {
  const raw = JSON.parse(fs.readFileSync(LIBRARY_PATH, 'utf8'));
  const items = raw.items || [];
  for (const item of items) {
    item._haystack = norm([item.ar, item.en, ...(item.altTitles || [])].filter(Boolean).join(' '));
  }
  return { generatedAt: raw.generatedAt, stats: raw.stats || {}, items };
}

const library = loadLibrary();

export const items = library.items;
export const stats = { ...library.stats, total: library.items.length };
const byId = new Map(items.map((item) => [item.id, item]));

export function getItem(id) {
  return byId.get(id) || null;
}

export function totalEpisodes() {
  return items.reduce((acc, item) => acc + (item.episodes || 0), 0);
}

/* ------------------------------------------------------------------ catalogs */

const COUNTRY_CATALOGS = [
  { iso: 'SA', id: 'saudi', name: 'مسلسلات سعودية' },
  { iso: 'KW', id: 'kuwaiti', name: 'مسلسلات كويتية' },
  { iso: 'AE', id: 'emirati', name: 'مسلسلات إماراتية' },
  { iso: 'QA', id: 'qatari', name: 'مسلسلات قطرية' },
  { iso: 'BH', id: 'bahraini', name: 'مسلسلات بحرينية' },
  { iso: 'OM', id: 'omani', name: 'مسلسلات عُمانية' },
  { gulf: true, id: 'gulf', name: 'مسلسلات خليجية' },
  { iso: 'EG', id: 'egyptian', name: 'مسلسلات مصرية' },
  { iso: 'SY', id: 'syrian', name: 'مسلسلات سورية' },
  { iso: 'LB', id: 'lebanese', name: 'مسلسلات لبنانية' },
  { iso: 'IQ', id: 'iraqi', name: 'مسلسلات عراقية' },
  { iso: 'JO', id: 'jordanian', name: 'مسلسلات أردنية' },
  { iso: 'MA', id: 'moroccan', name: 'مسلسلات مغربية' },
  { iso: 'TN', id: 'tunisian', name: 'مسلسلات تونسية' },
  { iso: 'DZ', id: 'algerian', name: 'مسلسلات جزائرية' },
  { other: true, id: 'other_arab', name: 'إنتاج عربي آخر' },
];

const DECADES = [
  { id: 'decade_2020', name: 'عقد 2020', from: 2020, to: 2029 },
  { id: 'decade_2010', name: 'عقد 2010', from: 2010, to: 2019 },
  { id: 'decade_2000', name: 'عقد 2000', from: 2000, to: 2009 },
  { id: 'decade_1990', name: 'عقد 1990', from: 1990, to: 1999 },
  { id: 'decade_classic', name: 'كلاسيكيات ما قبل 1990', from: 1900, to: 1989 },
];

const GENRE_CATALOG_KEYS = [
  'drama', 'comedy', 'action', 'crime', 'mystery', 'thriller', 'romance', 'horror',
  'family', 'history', 'war', 'adventure', 'animation', 'fantasy', 'scifi', 'biography',
  'music', 'sport', 'documentary', 'reality',
];

const hasIso = (item, iso) => item.country === iso || (item.countries || []).includes(iso);
const hasGulf = (item) => (item.countries || [item.country]).some((iso) => GULF_ISOS.includes(iso));

function buildCatalogs() {
  const catalogs = [];
  const push = (id, name, filter, extra = {}) => catalogs.push({ id, name, filter, ...extra });

  push('arabic_popular', 'الأكثر شهرة', () => true);
  push('featured', 'مختارات مميزة', (item) => Boolean(item.featured) || (item.rating || 0) >= 7.5);

  const known = new Set(['SA', 'KW', 'AE', 'QA', 'BH', 'OM', 'EG', 'SY', 'LB', 'IQ', 'JO', 'MA', 'TN', 'DZ']);
  for (const def of COUNTRY_CATALOGS) {
    if (def.gulf) {
      const count = items.filter(hasGulf).length;
      if (count) push(def.id, def.name, hasGulf);
    } else if (def.other) {
      const filter = (item) => !known.has(item.country);
      if (items.filter(filter).length) push(def.id, def.name, filter);
    } else {
      const filter = (item) => hasIso(item, def.iso);
      if (items.filter(filter).length) push(def.id, def.name, filter);
    }
  }

  push('classic', 'مسلسلات كلاسيكية', (item) => (item.year || 0) > 0 && item.year <= 2005);
  push('modern', 'مسلسلات حديثة', (item) => (item.year || 0) >= 2015);
  for (const d of DECADES) {
    const filter = (item) => (item.year || 0) >= d.from && (item.year || 0) <= d.to;
    if (items.filter(filter).length) push(d.id, d.name, filter);
  }
  for (const key of GENRE_CATALOG_KEYS) {
    const filter = (item) => (item.genres || []).includes(key);
    if (items.filter(filter).length) push(`genre_${key}`, `أعمال ${genreLabel(key)}`, filter);
  }
  return catalogs;
}

export const catalogs = buildCatalogs();
const catalogById = new Map(catalogs.map((c) => [c.id, c]));

export function catalogMetaList() {
  return catalogs.map((c) => ({ id: c.id, name: c.name }));
}

/* -------------------------------------------------------------------- search */

export function searchItems(query, { limit = 60 } = {}) {
  const q = norm(query);
  if (!q) return [];
  const terms = q.split(' ').filter(Boolean);
  const scored = [];
  for (const item of items) {
    const hay = item._haystack;
    if (!q || !hay.includes(terms[0])) {
      // still allow terms where the first term is a prefix mismatch; check any term
      if (!terms.some((t) => hay.includes(t))) continue;
    }
    let score = 0;
    if (hay === q) score += 100;
    if (hay.includes(q)) score += 50;
    for (const t of terms) if (hay.includes(t)) score += 8;
    if (norm(item.ar).includes(q)) score += 20;
    if (norm(item.en).includes(q)) score += 12;
    if (score <= 0) continue;
    score += Math.min(item.popularity || 0, 400) / 50;
    scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.item);
}

/* ------------------------------------------------------------ catalog listing */

const SORTS = {
  popular: (a, b) => (b.popularity || 0) - (a.popularity || 0),
  rating: (a, b) => (b.rating || 0) - (a.rating || 0) || (b.popularity || 0) - (a.popularity || 0),
  year: (a, b) => (b.year || 0) - (a.year || 0) || (b.popularity || 0) - (a.popularity || 0),
  oldest: (a, b) => (a.year || 9999) - (b.year || 9999),
  title: (a, b) => String(a.ar).localeCompare(String(b.ar), 'ar'),
};

export function listCatalog({ catalogId = 'arabic_popular', search = '', sort = 'popular', skip = 0, limit = 100 } = {}) {
  let list;
  if (search) {
    list = searchItems(search, { limit: Math.max(limit + skip, 60) });
  } else {
    const def = catalogById.get(catalogId) || catalogById.get('arabic_popular');
    list = items.filter(def.filter);
    list = [...list].sort(SORTS[sort] || SORTS.popular);
  }
  return { total: list.length, items: list.slice(skip, skip + limit) };
}

export function preferredSort(catalogId) {
  if (catalogId === 'classic' || catalogId === 'decade_classic' || catalogId === 'decade_1990') return 'rating';
  if (catalogId.startsWith('decade_')) return 'year';
  return 'popular';
}

/* ---------------------------------------------------------- Stremio meta shapes */

export function toPreview(item) {
  const year = item.year ? String(item.year) : undefined;
  return {
    id: item.id,
    type: 'series',
    name: item.ar,
    originalName: item.en !== item.ar ? item.en : undefined,
    poster: item.poster,
    posterShape: 'poster',
    releaseInfo: year,
    imdbRating: item.rating ? String(item.rating) : undefined,
    genres: item.genresAr,
    description: item.descAr,
    country: countryLabel(item.country),
  };
}

export function toCard(item) {
  return {
    id: item.id,
    ar: item.ar,
    en: item.en,
    year: item.year,
    endYear: item.endYear,
    rating: item.rating,
    country: item.country,
    countryAr: item.country ? countryLabel(item.country) : '',
    genres: item.genres,
    genresAr: item.genresAr,
    poster: item.poster,
    background: item.background,
    episodes: item.episodes,
    seasons: (item.seasons || []).length,
    descAr: item.descAr,
    featured: Boolean(item.featured),
  };
}

function releaseInfo(item) {
  if (!item.year) return undefined;
  if (item.endYear && item.endYear !== item.year) return `${item.year}–${item.endYear}`;
  return String(item.year);
}

function synthesizeVideos(item) {
  const out = [];
  const seasons = (item.seasons || []).length ? item.seasons : [{ season: 1, episodes: item.episodes || 1 }];
  for (const s of seasons) {
    for (let e = 1; e <= Math.max(s.episodes, 1); e += 1) {
      out.push({
        id: `${item.id}:${s.season}:${e}`,
        title: `الحلقة ${e}`,
        name: `الحلقة ${e}`,
        season: s.season,
        episode: e,
        number: e,
        released: undefined,
        thumbnail: undefined,
        overview: '',
      });
    }
  }
  return out;
}

function mapCinemetaVideos(imdbId, videos) {
  return videos
    .filter((v) => Number.isFinite(Number(v.season)) && Number.isFinite(Number(v.episode)))
    .map((v) => {
      const season = Number(v.season);
      const episode = Number(v.episode);
      return {
        id: `${imdbId}:${season}:${episode}`,
        title: `الحلقة ${episode}`,
        name: `الحلقة ${episode}`,
        season,
        episode,
        number: episode,
        released: v.firstAired || v.released || undefined,
        thumbnail: v.thumbnail || undefined,
        overview: v.overview || v.description || '',
        rating: v.rating || undefined,
      };
    })
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
}

/** Full Stremio meta object, enriched with live episode data from Cinemeta. */
export async function buildMeta(imdbId) {
  const item = getItem(imdbId);
  if (!item) return null;

  let videos = null;
  let live = null;
  try {
    live = await cinemetaMeta(imdbId);
    if (live && Array.isArray(live.videos) && live.videos.length) videos = mapCinemetaVideos(imdbId, live.videos);
  } catch {
    videos = null;
  }
  if (!videos || !videos.length) videos = synthesizeVideos(item);

  return {
    id: item.id,
    type: 'series',
    name: item.ar,
    originalName: item.en !== item.ar ? item.en : undefined,
    description: item.descAr,
    poster: item.poster,
    posterShape: 'poster',
    background: item.background || undefined,
    logo: item.logo || undefined,
    releaseInfo: releaseInfo(item),
    imdbRating: item.rating ? String(item.rating) : undefined,
    genres: item.genresAr,
    country: item.country ? countryLabel(item.country) : undefined,
    videos,
    behaviorHints: { defaultVideoId: null, hasScheduledVideos: false },
    _source: live ? 'cinemeta+wikidata' : 'wikidata',
  };
}
