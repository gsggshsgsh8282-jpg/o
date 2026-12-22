// Arabic text normalisation helpers shared by the search engine and the stream matcher.

const DIACRITICS = /[\u064B-\u0652\u0670\u0640\u06D6-\u06ED]/g;
const AR_DIGITS = { '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9', '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9' };

export function toAsciiDigits(text = '') {
  return String(text).replace(/[٠-٩۰-۹]/g, (d) => AR_DIGITS[d] ?? d);
}

/** Normalise Arabic orthography so أ/ا, ي/ى, ة/ه and diacritics compare equal. */
export function norm(text = '') {
  let s = toAsciiDigits(String(text)).toLowerCase();
  s = s.replace(DIACRITICS, '');
  s = s.replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627');
  s = s.replace(/\u0649/g, '\u064A');
  s = s.replace(/\u0626/g, '\u064A');
  s = s.replace(/\u0624/g, '\u0648');
  s = s.replace(/\u0629/g, '\u0647');
  s = s.replace(/\u0621/g, '');
  s = s.replace(/[^\p{L}\p{N}]+/gu, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

const STOPWORDS = new Set(['مسلسل', 'مسلسلات', 'الجزء', 'الجز', 'الموسم', 'series', 'season', 'part', 'the', 'and', 'of']);

/** Significant words of a title, used to test whether a video belongs to a series. */
export function titleWords(title) {
  return norm(title)
    .split(' ')
    .filter((w) => w.length > 1 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
}

/** True when every significant word of `title` is present in `haystack` (already normalised). */
export function matchesSeries(haystack, title) {
  const words = titleWords(title);
  if (!words.length) return false;
  return words.every((w) => haystack.includes(w));
}

export function parseDuration(label = '') {
  const parts = String(label).split(':').map((n) => parseInt(n, 10));
  if (parts.some(Number.isNaN)) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

export function formatDuration(seconds = 0) {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = String(m).padStart(2, '0');
  const rr = String(r).padStart(2, '0');
  return h ? `${h}:${mm}:${rr}` : `${m}:${rr}`;
}

/**
 * Find the episode number(s) mentioned in a video title.
 * Returns an array of ints; explicit "الحلقة N" / "ep N" markers are ranked first.
 */
export function findEpisodeNumbers(rawText = '') {
  const text = norm(rawText);
  const explicit = [];
  const loose = [];
  const patterns = [
    /(?:الحلقه|حلقه|ح)\s*(\d{1,4})/g,
    /(?:episode|ep|e)\s*(\d{1,4})/g,
    /(\d{1,4})\s*من\s*\d{1,4}/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text))) explicit.push(parseInt(m[1], 10));
  }
  const digits = text.match(/\b\d{1,4}\b/g) || [];
  for (const d of digits) loose.push(parseInt(d, 10));
  return { explicit: [...new Set(explicit)], loose: [...new Set(loose)] };
}

const SEASON_WORDS = {
  'اول': 1,
  'ثاني': 2,
  'ثالث': 3,
  'رابع': 4,
  'خامس': 5,
  'سادس': 6,
  'سابع': 7,
  'ثامن': 8,
  'تاسع': 9,
  'عاشر': 10,
};

export function findSeasonNumber(rawText = '') {
  const text = norm(rawText);
  const m = text.match(
    /(?:الموسم|موسم|season|الجزء|الجز|جزء|جز|part)\s*(?:ال)?(\d{1,3}|اول|ثاني|ثالث|رابع|خامس|سادس|سابع|ثامن|تاسع|عاشر)/
  );
  if (!m) return null;
  if (/^\d+$/.test(m[1])) return parseInt(m[1], 10);
  return SEASON_WORDS[m[1]] ?? null;
}
