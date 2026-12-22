// Client app: browse catalogs, Arabic/English search, series details, episodes, streams and subtitles.

const $ = (id) => document.getElementById(id);
const PAGE_SIZE = 24;

const state = {
  config: null,
  catalogId: 'arabic_popular',
  catalogName: 'الأكثر شهرة',
  sort: 'popular',
  search: '',
  skip: 0,
  total: 0,
  items: [],
  loading: false,
  modalItem: null,
  meta: null,
  season: 1,
  episode: null,
  streams: [],
  activeStreamIndex: -1,
  requestSeq: 0,
};

const COLLECTION_IDS = ['arabic_popular', 'featured', 'gulf', 'classic', 'modern'];
const COUNTRY_IDS = ['saudi', 'kuwaiti', 'emirati', 'qatari', 'bahraini', 'omani', 'egyptian', 'syrian', 'lebanese', 'iraqi', 'jordanian', 'moroccan', 'tunisian', 'algerian', 'other_arab'];
const DECADE_IDS = ['decade_2020', 'decade_2010', 'decade_2000', 'decade_1990', 'decade_classic'];

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

async function api(path) {
  const res = await fetch(path, { headers: { Accept: 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
  return data;
}

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 2200);
}

function yearLabel(item) {
  if (!item.year) return 'غير محدد';
  return item.endYear && item.endYear !== item.year ? `${item.year}–${item.endYear}` : String(item.year);
}

function defaultSort(catalogId) {
  if (catalogId === 'classic' || catalogId === 'decade_classic' || catalogId === 'decade_1990') return 'rating';
  if (catalogId.startsWith('decade_')) return 'year';
  return 'popular';
}

/* ---------------------------------------------------------------- hero/install */

function renderHero(config) {
  const { stats, manifestUrl, installUrl, stremioWebUrl } = config;
  $('stats').innerHTML = `
    <div class="stat"><b>${Number(stats.series || 0).toLocaleString('en-US')}</b><span>مسلسل في المكتبة</span></div>
    <div class="stat"><b>${Number(stats.episodes || 0).toLocaleString('en-US')}</b><span>حلقة موثقة</span></div>
    <div class="stat"><b>${Number(stats.countries || 0)}</b><span>دولة عربية</span></div>
    <div class="stat"><b>${Object.keys(stats.byGenre || {}).length}</b><span>تصنيف نوعي</span></div>`;
  $('manifestUrl').textContent = manifestUrl;
  $('installBtn').href = installUrl;
  $('stremioWebBtn').href = stremioWebUrl;
  $('installTopBtn').href = '#install';
  $('installTopBtn').onclick = null;
}

function copyManifest() {
  const url = state.config?.manifestUrl;
  if (!url) return;
  const done = () => toast('تم نسخ رابط الإضافة — الصقه في Stremio');
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(url).then(done).catch(() => fallbackCopy(url, done));
  } else {
    fallbackCopy(url, done);
  }
}

function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    done();
  } catch {
    toast('انسخ الرابط يدوياً من بطاقة التثبيت');
  }
  ta.remove();
}

/* -------------------------------------------------------------------- filters */

function renderFilters(catalogs) {
  const byId = new Map(catalogs.map((c) => [c.id, c]));
  const order = (ids) => ids.map((id) => byId.get(id)).filter(Boolean);
  const fill = (containerId, list) => {
    const el = $(containerId);
    el.innerHTML = '';
    for (const c of list) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `chip${c.id === state.catalogId ? ' active' : ''}`;
      b.dataset.id = c.id;
      b.textContent = c.name;
      el.appendChild(b);
    }
  };
  fill('chipsCollections', order(COLLECTION_IDS));
  fill('chipsCountries', order(COUNTRY_IDS));
  fill('chipsDecades', order(DECADE_IDS));
  fill('chipsGenres', catalogs.filter((c) => c.id.startsWith('genre_')).map((c) => ({ id: c.id, name: c.name.replace(/^أعمال\s+/, '') })));
}

function setActiveChip(catalogId) {
  document.querySelectorAll('.chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.id === catalogId);
  });
}

function catalogName(catalogId) {
  return state.config?.catalogs?.find((c) => c.id === catalogId)?.name || 'المسلسلات';
}

function selectCatalog(catalogId) {
  state.catalogId = catalogId;
  state.catalogName = catalogName(catalogId);
  state.search = '';
  $('searchInput').value = '';
  $('clearSearch').classList.add('hidden');
  state.sort = defaultSort(catalogId);
  $('sortSelect').value = state.sort;
  setActiveChip(catalogId);
  state.skip = 0;
  loadCatalog(true);
}

/* ---------------------------------------------------------------------- grid */

function cardHtml(item) {
  const genres = (item.genresAr || []).slice(0, 2).join(' · ');
  return `
    <article class="card" data-id="${esc(item.id)}" tabindex="0" role="button" aria-label="${esc(item.ar)}">
      <div class="poster">
        <img loading="lazy" src="${esc(item.poster)}" alt="${esc(item.ar)}" onerror="this.src='https://images.metahub.space/poster/medium/${esc(item.id)}/img'" />
        ${item.rating ? `<span class="badge rating">★ ${Number(item.rating).toFixed(1)}</span>` : ''}
        ${item.countryAr ? `<span class="badge country">${esc(item.countryAr)}</span>` : ''}
        <span class="play-hint" aria-hidden="true">▶</span>
      </div>
      <div class="card-body">
        <h4>${esc(item.ar)}</h4>
        <p class="en">${esc(item.en && item.en !== item.ar ? item.en : '')}</p>
        <div class="card-meta">
          <span>${esc(yearLabel(item))}</span>
          ${genres ? `<span class="dot">•</span><span>${esc(genres)}</span>` : ''}
        </div>
      </div>
    </article>`;
}

function renderGrid() {
  const grid = $('grid');
  if (state.loading && !state.items.length) {
    grid.innerHTML = Array.from({ length: 12 }, () => '<div class="skeleton"></div>').join('');
  } else {
    grid.innerHTML = state.items.map(cardHtml).join('');
  }
  $('emptyState').classList.toggle('hidden', state.loading || state.items.length > 0);
  $('loadMore').classList.toggle('hidden', state.loading || state.search !== '' || state.items.length >= state.total);
  $('loadMore').textContent = state.loading ? 'جارٍ التحميل…' : 'عرض المزيد';
  $('loadMore').disabled = state.loading;
  const title = state.search
    ? `نتائج البحث عن «${state.search}»`
    : state.catalogName;
  $('catalogTitle').textContent = title;
  $('catalogSub').textContent = state.loading && !state.items.length
    ? 'جارٍ تحميل المسلسلات…'
    : `${Number(state.total || state.items.length).toLocaleString('en-US')} عمل معروض${state.search ? '' : ` في قسم «${state.catalogName}»`}`;
}

async function loadCatalog(reset = false) {
  if (reset) {
    state.skip = 0;
    state.items = [];
    state.total = 0;
  }
  state.loading = true;
  renderGrid();
  const seq = ++state.requestSeq;
  try {
    let data;
    if (state.search) {
      data = await api(`/api/catalog/${encodeURIComponent(state.catalogId)}?search=${encodeURIComponent(state.search)}&sort=${encodeURIComponent(state.sort)}&skip=0&limit=60`);
      if (seq !== state.requestSeq) return;
      state.items = data.items || [];
      state.total = state.items.length;
    } else {
      const params = new URLSearchParams({ sort: state.sort, skip: String(state.skip), limit: String(PAGE_SIZE) });
      data = await api(`/api/catalog/${encodeURIComponent(state.catalogId)}?${params}`);
      if (seq !== state.requestSeq) return;
      state.items = state.items.concat(data.items || []);
      state.total = data.total || state.items.length;
      state.skip = state.items.length;
    }
  } catch {
    if (seq === state.requestSeq) {
      state.total = state.items.length;
    }
  }
  if (seq !== state.requestSeq) return;
  state.loading = false;
  renderGrid();
}

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

/* --------------------------------------------------------------------- modal */

function openModal(item) {
  state.modalItem = item;
  state.meta = null;
  state.streams = [];
  state.episode = null;
  state.activeStreamIndex = -1;

  const hero = $('modalHero');
  hero.style.backgroundImage = `url("${item.background || item.poster}")`;
  hero.innerHTML = `
    <img class="modal-poster" src="${esc(item.poster)}" alt="${esc(item.ar)}" />
    <div class="modal-head">
      <h2 id="modalTitle">${esc(item.ar)}</h2>
      <p class="en">${esc(item.en && item.en !== item.ar ? item.en : '')}</p>
      <div class="modal-chips">
        ${item.countryAr ? `<span class="mchip teal">${esc(item.countryAr)}</span>` : ''}
        <span class="mchip">${esc(yearLabel(item))}</span>
        ${item.rating ? `<span class="mchip gold">★ ${Number(item.rating).toFixed(1)} / 10</span>` : ''}
        ${(item.genresAr || []).map((g) => `<span class="mchip">${esc(g)}</span>`).join('')}
      </div>
    </div>`;
  $('modalDesc').textContent = item.descAr || '';
  $('modalChips').innerHTML = '';
  $('episodeGrid').innerHTML = '<div class="note">جارٍ تحميل الحلقات…</div>';
  $('seasonSelect').innerHTML = '';
  $('playerSection').classList.add('hidden');
  $('playerFrame').innerHTML = '';
  $('streamList').innerHTML = '';
  $('subsList').innerHTML = '';
  $('modal').classList.remove('hidden');
  document.body.style.overflow = 'hidden';

  loadMeta(item.id);
}

async function loadMeta(id) {
  try {
    const data = await api(`/api/meta/${encodeURIComponent(id)}`);
    if (!state.modalItem || state.modalItem.id !== id) return;
    state.meta = data.meta;
    if (data.meta?.description) $('modalDesc').textContent = data.meta.description;
    renderSeasons(data.meta);
  } catch {
    $('episodeGrid').innerHTML = '<div class="note">تعذّر تحميل بيانات الحلقات. حاول مرة أخرى.</div>';
  }
}

function renderSeasons(meta) {
  const videos = (meta?.videos || []).filter((v) => v.season >= 1 && v.episode >= 1);
  const seasons = [...new Set(videos.map((v) => v.season))].sort((a, b) => a - b);
  const select = $('seasonSelect');
  if (!seasons.length) {
    select.innerHTML = '';
    $('episodeGrid').innerHTML = '<div class="note">لا تتوفر قائمة حلقات لهذا العمل حالياً.</div>';
    return;
  }
  select.innerHTML = seasons.map((s) => `<option value="${s}">الموسم ${s}</option>`).join('');
  if (!seasons.includes(state.season)) state.season = seasons[0];
  select.value = String(state.season);
  renderEpisodes(videos);
}

function renderEpisodes(videos) {
  const list = videos.filter((v) => v.season === state.season).sort((a, b) => a.episode - b.episode);
  const grid = $('episodeGrid');
  if (!list.length) {
    grid.innerHTML = '<div class="note">لا تتوفر حلقات في هذا الموسم.</div>';
    return;
  }
  grid.innerHTML = list.map((v) => {
    const active = state.episode === v.episode;
    const sub = v.released ? `<small>${esc(String(v.released).slice(0, 10))}</small>` : '';
    return `<button type="button" class="ep-btn${active ? ' active' : ''}" data-episode="${v.episode}">الحلقة ${v.episode}${sub}</button>`;
  }).join('');
}

function closeModal() {
  $('modal').classList.add('hidden');
  state.modalItem = null;
  state.meta = null;
  state.streams = [];
  state.episode = null;
  $('playerFrame').innerHTML = '';
  document.body.style.overflow = '';
}

/* ---------------------------------------------------------- streams & player */

async function playEpisode(season, episode) {
  const item = state.modalItem;
  if (!item) return;
  state.season = season;
  state.episode = episode;
  state.streams = [];
  state.activeStreamIndex = -1;
  if (state.meta) renderEpisodes(state.meta.videos || []);
  const section = $('playerSection');
  section.classList.remove('hidden');
  $('playerTitle').textContent = `الموسم ${season} · الحلقة ${episode}`;
  $('playerFrame').innerHTML = '<div class="placeholder">جارٍ البحث عن مصادر بث لهذه الحلقة…</div>';
  $('streamList').innerHTML = '<div class="note">جارٍ تجهيز المصادر والترجمات…</div>';
  $('subsList').innerHTML = '';
  section.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  try {
    const data = await api(`/api/streams/${encodeURIComponent(item.id)}/${season}/${episode}`);
    if (!state.modalItem || state.modalItem.id !== item.id || state.episode !== episode || state.season !== season) return;
    state.streams = data.streams || [];
    renderStreams(data.streams || []);
    renderSubtitles(data.subtitles || []);
  } catch {
    $('streamList').innerHTML = '<div class="note">تعذّر جلب المصادر الآن. حاول مرة أخرى.</div>';
    $('playerFrame').innerHTML = '<div class="placeholder">تعذّر جلب المصادر</div>';
  }
}

function renderStreams(streams) {
  const frame = $('playerFrame');
  const list = $('streamList');
  if (!streams.length) {
    frame.innerHTML = '<div class="placeholder">لم نعثر على مصدر بث لهذه الحلقة حالياً<div class="muted small">جرّب حلقة أخرى أو موسماً آخر — المكتبة تُحدّث المصادر تلقائياً.</div></div>';
    list.innerHTML = '';
    return;
  }
  frame.innerHTML = '<div class="placeholder">اختر مصدراً من القائمة أدناه لتشغيل الحلقة</div>';
  list.innerHTML = streams.map((s, i) => {
    const isYT = s.provider === 'youtube';
    const canEmbed = Boolean(s.embedUrl);
    return `
      <div class="stream-card" data-index="${i}">
        <div class="stream-info">
          <div class="stream-top">
            <span class="prov${isYT ? ' yt' : ''}">${esc(s.name)}</span>
            <span class="vbadge ${s.verified ? 'ok' : 'maybe'}">${s.verified ? 'مطابقة مؤكدة للعنوان والحلقة' : 'نتيجة عامة'}</span>
            ${s.official ? '<span class="vbadge official">ناشر رسمي</span>' : ''}
            ${s.duration ? `<span class="vbadge">${Math.round(s.duration / 60)} دقيقة</span>` : ''}
          </div>
          <p class="stream-title">${esc(s.title)}</p>
          ${s.description ? `<p class="stream-desc">${esc(s.description)}</p>` : ''}
        </div>
        <div class="stream-actions">
          ${canEmbed ? `<button type="button" class="btn small primary" data-play="${i}">▶ تشغيل هنا</button>` : ''}
          ${s.watchUrl ? `<a class="btn small ghost" href="${esc(s.watchUrl)}" target="_blank" rel="noopener">فتح المصدر</a>` : ''}
        </div>
      </div>`;
  }).join('');
}

function startPlayback(index) {
  const stream = state.streams[index];
  if (!stream) return;
  state.activeStreamIndex = index;
  const frame = $('playerFrame');
  const direct = stream.directUrl || stream.url || '';
  const isDirectMp4 = /\.(mp4|m4v|webm)(\?|$)/i.test(direct);
  const isHls = /\.m3u8(\?|$)/i.test(direct);
  if (stream.provider === 'internetarchive' && isDirectMp4) {
    frame.innerHTML = `<video src="${esc(direct)}" controls autoplay playsinline></video>`;
  } else if (isHls && window.Hls && window.Hls.isSupported()) {
    frame.innerHTML = `<video id="hlsPlayer" controls autoplay playsinline></video>`;
    const video = $('hlsPlayer');
    const hls = new window.Hls({ enableWorker: true });
    hls.loadSource(direct);
    hls.attachMedia(video);
    hls.on(window.Hls.Events.ERROR, (event, data) => {
      if (data.fatal) {
        frame.innerHTML = `<div class="placeholder">تعذّر تشغيل البث المباشر هنا${stream.watchUrl ? `<br/><a class="btn small ghost" href="${esc(stream.watchUrl)}" target="_blank" rel="noopener">فتح المصدر</a>` : ''}</div>`;
      }
    });
  } else if (stream.embedUrl) {
    const url = stream.embedUrl.includes('?') ? `${stream.embedUrl}&autoplay=1` : `${stream.embedUrl}?autoplay=1`;
    frame.innerHTML = `<iframe src="${esc(url)}" title="${esc(stream.title)}" allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="origin"></iframe>`;
  } else if (isDirectMp4) {
    frame.innerHTML = `<video src="${esc(direct)}" controls autoplay playsinline></video>`;
  } else if (direct) {
    frame.innerHTML = `<div class="placeholder">هذا المصدر يُشغَّل داخل تطبيق Stremio.<br/><a class="btn small ghost" href="${esc(direct)}" target="_blank" rel="noopener">فتح الرابط</a></div>`;
  }
  document.querySelectorAll('.stream-card').forEach((card) => {
    card.classList.toggle('playing', Number(card.dataset.index) === index);
  });
}

function renderSubtitles(subs) {
  const box = $('subsList');
  if (!subs.length) {
    box.innerHTML = '<div class="note">لا تتوفر ترجمة منفصلة لهذه الحلقة في الخدمة العامة حالياً. يمكنك استخدام خيار الترجمة التلقائية داخل مشغل Stremio.</div>';
    return;
  }
  const arabic = subs.filter((s) => s.lang === 'ara');
  const others = subs.filter((s) => s.lang !== 'ara');
  box.innerHTML = [...arabic, ...others]
    .map((s) => {
      const isAr = s.lang === 'ara';
      const label = isAr ? 'العربية' : s.lang.toUpperCase();
      return `<div class="sub-item${isAr ? '' : ' other'}">
        <span><span class="lang-tag">${esc(label)}</span> · ترجمة Stremio جاهزة</span>
        <a href="${esc(s.url)}" target="_blank" rel="noopener">تحميل</a>
      </div>`;
    })
    .join('');
}

/* -------------------------------------------------------------------- events */

function bindEvents() {
  $('copyUrlBtn').addEventListener('click', copyManifest);
  $('copyTopBtn').addEventListener('click', copyManifest);

  $('searchInput').addEventListener(
    'input',
    debounce((event) => {
      const value = event.target.value.trim();
      state.search = value;
      $('clearSearch').classList.toggle('hidden', !value);
      state.skip = 0;
      loadCatalog(true);
    }, 320)
  );

  $('clearSearch').addEventListener('click', () => {
    $('searchInput').value = '';
    state.search = '';
    $('clearSearch').classList.add('hidden');
    loadCatalog(true);
  });

  $('filterRows').addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    selectCatalog(chip.dataset.id);
  });

  $('sortSelect').addEventListener('change', (event) => {
    state.sort = event.target.value;
    if (!state.search) {
      state.skip = 0;
      loadCatalog(true);
    }
  });

  $('loadMore').addEventListener('click', () => loadCatalog(false));

  $('grid').addEventListener('click', (event) => {
    const card = event.target.closest('.card');
    if (!card) return;
    const item = state.items.find((it) => it.id === card.dataset.id);
    if (item) openModal(item);
  });
  $('grid').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const card = event.target.closest('.card');
    if (!card) return;
    event.preventDefault();
    const item = state.items.find((it) => it.id === card.dataset.id);
    if (item) openModal(item);
  });

  $('modal').addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) {
      closeModal();
      return;
    }
    const ep = event.target.closest('.ep-btn');
    if (ep) {
      playEpisode(state.season, Number(ep.dataset.episode));
      return;
    }
    const play = event.target.closest('[data-play]');
    if (play) startPlayback(Number(play.dataset.play));
  });

  $('seasonSelect').addEventListener('change', (event) => {
    state.season = Number(event.target.value);
    state.episode = null;
    $('playerSection').classList.add('hidden');
    if (state.meta) renderEpisodes(state.meta.videos || []);
  });

  $('closePlayer').addEventListener('click', () => {
    $('playerSection').classList.add('hidden');
    $('playerFrame').innerHTML = '';
    state.episode = null;
    if (state.meta) renderEpisodes(state.meta.videos || []);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('modal').classList.contains('hidden')) closeModal();
  });
}

/* ---------------------------------------------------------------------- init */

async function init() {
  bindEvents();
  try {
    const config = await api('/api/config');
    state.config = config;
    renderHero(config);
    renderFilters(config.catalogs || []);
  } catch {
    $('stats').innerHTML = '<div class="stat"><b>—</b><span>تعذّر تحميل الإعدادات</span></div>';
  }
  await loadCatalog(true);
}

init();
