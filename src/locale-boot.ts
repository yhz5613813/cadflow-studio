import { LOCALE_HEADER, langOf, setLangResolver } from '../shared/i18n';

// Imported first by main.tsx: fixes the frame's language before any component renders,
// and tags the workbench's own API requests so server messages come back in the same language.
const locale = new URLSearchParams(location.search).get('locale');
const language = langOf(locale);
setLangResolver(() => language);
// Chinese variants keep the host's own id (zh-TW glyphs differ); other languages get English copy.
document.documentElement.lang = language === 'en' ? 'en' : locale || 'zh-CN';
document.title = language === 'en' ? 'CAStudio · Engineering workspace' : 'CAStudio · 工程工作空间';

const nativeFetch = window.fetch.bind(window);
window.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  if (url.origin !== location.origin) return nativeFetch(input, init);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set(LOCALE_HEADER, language);
  return nativeFetch(input, { ...init, headers });
};
