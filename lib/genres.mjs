// Canonical genre keys, Arabic labels and the ISO country labels used by catalogs.

export const GENRES = [
  { key: 'drama', en: ['Drama'], ar: 'دراما' },
  { key: 'comedy', en: ['Comedy'], ar: 'كوميديا' },
  { key: 'action', en: ['Action'], ar: 'أكشن' },
  { key: 'crime', en: ['Crime'], ar: 'جريمة' },
  { key: 'mystery', en: ['Mystery'], ar: 'غموض' },
  { key: 'thriller', en: ['Thriller'], ar: 'إثارة' },
  { key: 'romance', en: ['Romance', 'Musical'], ar: 'رومانسي' },
  { key: 'horror', en: ['Horror'], ar: 'رعب' },
  { key: 'family', en: ['Family'], ar: 'عائلي' },
  { key: 'history', en: ['History'], ar: 'تاريخي' },
  { key: 'war', en: ['War'], ar: 'حربي' },
  { key: 'biography', en: ['Biography'], ar: 'سيرة ذاتية' },
  { key: 'adventure', en: ['Adventure'], ar: 'مغامرة' },
  { key: 'animation', en: ['Animation'], ar: 'رسوم متحركة' },
  { key: 'scifi', en: ['Sci-Fi', 'SciFi'], ar: 'خيال علمي' },
  { key: 'fantasy', en: ['Fantasy'], ar: 'فانتازيا' },
  { key: 'music', en: ['Music'], ar: 'موسيقي' },
  { key: 'sport', en: ['Sport'], ar: 'رياضي' },
  { key: 'documentary', en: ['Documentary'], ar: 'وثائقي' },
  { key: 'reality', en: ['Reality-TV'], ar: 'تلفزيون الواقع' },
  { key: 'talkshow', en: ['Talk-Show'], ar: 'حوارية' },
  { key: 'gameshow', en: ['Game-Show'], ar: 'مسابقات' },
  { key: 'western', en: ['Western'], ar: 'غربي' },
];

const EN_TO_KEY = new Map();
for (const g of GENRES) for (const en of g.en) EN_TO_KEY.set(en.toLowerCase(), g.key);

export const GENRE_AR = Object.fromEntries(GENRES.map((g) => [g.key, g.ar]));
export const GENRE_ORDER = GENRES.map((g) => g.key);

export function genresFromEnglish(list = []) {
  const keys = [];
  for (const raw of list) {
    const key = EN_TO_KEY.get(String(raw).toLowerCase());
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

export function genreLabel(key) {
  return GENRE_AR[key] || key;
}

export const COUNTRIES = {
  SA: { ar: 'السعودية', en: 'Saudi Arabia', gulf: true },
  KW: { ar: 'الكويت', en: 'Kuwait', gulf: true },
  AE: { ar: 'الإمارات', en: 'United Arab Emirates', gulf: true },
  QA: { ar: 'قطر', en: 'Qatar', gulf: true },
  BH: { ar: 'البحرين', en: 'Bahrain', gulf: true },
  OM: { ar: 'عُمان', en: 'Oman', gulf: true },
  EG: { ar: 'مصر', en: 'Egypt', gulf: false },
  SY: { ar: 'سوريا', en: 'Syria', gulf: false },
  LB: { ar: 'لبنان', en: 'Lebanon', gulf: false },
  JO: { ar: 'الأردن', en: 'Jordan', gulf: false },
  IQ: { ar: 'العراق', en: 'Iraq', gulf: false },
  YE: { ar: 'اليمن', en: 'Yemen', gulf: false },
  MA: { ar: 'المغرب', en: 'Morocco', gulf: false },
  TN: { ar: 'تونس', en: 'Tunisia', gulf: false },
  DZ: { ar: 'الجزائر', en: 'Algeria', gulf: false },
  PS: { ar: 'فلسطين', en: 'Palestine', gulf: false },
  LY: { ar: 'ليبيا', en: 'Libya', gulf: false },
  SD: { ar: 'السودان', en: 'Sudan', gulf: false },
};

export const GULF_ISOS = Object.keys(COUNTRIES).filter((iso) => COUNTRIES[iso].gulf);
export const COUNTRY_PRIORITY = ['SA', 'KW', 'AE', 'QA', 'BH', 'OM', 'EG', 'SY', 'LB', 'JO', 'IQ', 'YE', 'MA', 'TN', 'DZ', 'PS', 'LY', 'SD'];

export function countryLabel(iso) {
  return COUNTRIES[iso]?.ar || iso;
}
