// Arabic-first subtitle aggregation built on the keyless OpenSubtitles v3 Stremio service.

import { isArabicLang, memo, openSubtitles } from './providers.mjs';

export function resolveSubtitles(idPath) {
  return memo(`subs:${idPath}`, 45 * 60 * 1000, async () => {
    let subs = [];
    try {
      subs = await openSubtitles(idPath);
    } catch {
      subs = [];
    }
    const arabic = subs.filter((s) => isArabicLang(s.lang));
    const others = subs.filter((s) => !isArabicLang(s.lang));
    return [...arabic, ...others].slice(0, 12).map((s) => {
      const out = {
        id: String(s.id ?? s.url ?? ''),
        url: s.url,
        lang: isArabicLang(s.lang) ? 'ara' : (s.lang || 'eng'),
      };
      if (s.SubEncoding) out.SubEncoding = s.SubEncoding;
      if (s.SubsHash) out.SubsHash = s.SubsHash;
      return out;
    });
  });
}
