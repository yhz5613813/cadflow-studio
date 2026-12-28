/**
 * Workbench language. Chinese is the default; English is used when the desktop shell runs in any non-Chinese language.
 * The browser resolves it once from the frame's `locale` query; the server resolves it per request (see server/locale.ts).
 * Call `tr` when the text is shown, never at module top level, so the server picks the requesting frame's language.
 */
export type Lang = 'zh' | 'en';

let resolve: () => Lang = () => 'zh';

export function setLangResolver(next: () => Lang): void { resolve = next; }

export const lang = (): Lang => resolve();

/** Picks the Chinese or English form of one piece of UI text. */
export const tr = (zh: string, en: string): string => (resolve() === 'en' ? en : zh);

/** Maps a host locale id (`zh-CN`, `en`, `fr`, ...) to the workbench language; a missing id keeps Chinese. */
export const langOf = (value: unknown): Lang => (typeof value === 'string' && value !== '' && !/^zh/i.test(value) ? 'en' : 'zh');

/** Request header the workbench sends with its own API calls. */
export const LOCALE_HEADER = 'x-cad-locale';
