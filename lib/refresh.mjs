// Automatic refresh scheduler: periodically expires cached metadata/source lookups and
// re-warms recently accessed series and episodes so new episodes/sources are picked up.
import { memoPurgePrefix, memoSweep, cinemetaMeta } from './providers.mjs';
import { resolveStreams } from './streams.mjs';
import { getItem } from './library.mjs';

const MAX_TRACKED_ITEMS = 200;
const MAX_TRACKED_EPISODES = 120;
const REWARM_EPISODES = 6;
const REWARM_ITEMS = 12;

const recentItems = new Map();
const recentEpisodes = new Map();

const state = {
  enabled: false,
  intervalMs: 0,
  lastRun: null,
  nextRunAt: null,
  lastDurationMs: 0,
  refreshedItems: 0,
  refreshedEpisodes: 0,
  lastError: null,
  runs: 0,
};

let timer = null;
let inFlight = null;

function touch(map, key, value, max) {
  map.delete(key);
  map.set(key, { ...value, last: Date.now() });
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function trackItem(id) {
  if (id) touch(recentItems, id, {});
}

export function trackEpisode(id, season, episode) {
  if (!id) return;
  const key = `${id}:${season}:${episode}`;
  touch(recentEpisodes, key, { id, season, episode }, MAX_TRACKED_EPISODES);
  trackItem(id);
}

export function getAutoRefreshStatus() {
  return {
    ...state,
    trackedItems: recentItems.size,
    trackedEpisodes: recentEpisodes.size,
  };
}

function trimRecent(map, max) {
  return [...map.entries()].sort((a, b) => b[1].last - a[1].last).slice(0, max);
}

async function doRefresh(reason) {
  const started = Date.now();
  state.runs += 1;
  try {
    memoPurgePrefix('streams:');
    memoPurgePrefix('dm:');
    memoPurgePrefix('yt:');
    memoPurgePrefix('ia:');
    memoSweep();

    // Refresh metadata for recently viewed series.
    const items = trimRecent(recentItems, REWARM_ITEMS);
    for (const [id] of items) memoPurgePrefix(`cm:meta:${id}`);
    let refreshedItems = 0;
    await Promise.all(
      items.map(async ([id]) => {
        try {
          const meta = await cinemetaMeta(id);
          if (meta) refreshedItems += 1;
        } catch {
          /* per-item failure must not stop the run */
        }
      })
    );

    // Re-warm stream lookups for recently watched episodes (old memo entries were purged above).
    const episodes = trimRecent(recentEpisodes, REWARM_EPISODES);
    let refreshedEpisodes = 0;
    for (const [, ep] of episodes) {
      const item = getItem(ep.id);
      if (!item) continue;
      try {
        await resolveStreams(item, ep.season, ep.episode);
        refreshedEpisodes += 1;
      } catch {
        /* per-episode failure must not stop the run */
      }
    }

    state.lastRun = new Date().toISOString();
    state.lastDurationMs = Date.now() - started;
    state.refreshedItems = refreshedItems;
    state.refreshedEpisodes = refreshedEpisodes;
    state.lastError = null;
    return { ok: true, reason, durationMs: state.lastDurationMs, refreshedItems, refreshedEpisodes };
  } catch (err) {
    state.lastRun = new Date().toISOString();
    state.lastDurationMs = Date.now() - started;
    state.lastError = err?.message || String(err);
    return { ok: false, reason, error: state.lastError };
  }
}

/** Run one refresh cycle (manual or scheduled). Concurrent calls share one run. */
export function refreshNow({ reason = 'manual' } = {}) {
  if (inFlight) return inFlight;
  inFlight = doRefresh(reason).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

function scheduleNext() {
  if (!state.enabled) return;
  state.nextRunAt = new Date(Date.now() + state.intervalMs).toISOString();
}

/** Start periodic refresh. Configure with AUTO_REFRESH_MS or AUTO_REFRESH_MINUTES (0 disables). */
export function startAutoRefresh() {
  const minutesRaw = process.env.AUTO_REFRESH_MINUTES;
  const msRaw = process.env.AUTO_REFRESH_MS;
  let ms = 20 * 60 * 1000;
  if (msRaw !== undefined && msRaw !== '') ms = Number(msRaw);
  else if (minutesRaw !== undefined && minutesRaw !== '') ms = Number(minutesRaw) * 60 * 1000;

  if (!Number.isFinite(ms) || ms <= 0) {
    state.enabled = false;
    state.intervalMs = 0;
    state.nextRunAt = null;
    return;
  }
  state.enabled = true;
  state.intervalMs = Math.max(60 * 1000, Math.floor(ms));
  scheduleNext();
  timer = setInterval(async () => {
    await refreshNow({ reason: 'scheduled' });
    scheduleNext();
  }, state.intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
}
