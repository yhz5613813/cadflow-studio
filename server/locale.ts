import { AsyncLocalStorage } from 'node:async_hooks';
import type express from 'express';
import { LOCALE_HEADER, langOf, setLangResolver, type Lang } from '../shared/i18n.js';

// Each request runs in the language its frame sent (header, or `locale` query for EventSource/links);
// work outside a request, such as the assistant's own API calls without the header, stays Chinese.
const current = new AsyncLocalStorage<Lang>();
setLangResolver(() => current.getStore() ?? 'zh');

/**
 * Starts background work (builds, simulations, publication tasks) outside the request's language, so the messages
 * it records stay Chinese like every other persisted record, and retry checks that compare messages keep matching.
 * @param start - Starts the work and returns its handle.
 * @returns What `start` returns.
 */
export const outsideRequest = <T>(start: () => T): T => current.exit(start);

export const localeMiddleware: express.RequestHandler = (req, _res, next) => {
  current.run(langOf(req.get(LOCALE_HEADER) ?? req.query.locale), next);
};
