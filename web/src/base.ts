/**
 * Where the site is served from: "/trains/" in production (jake.ie/trains),
 * set by `base` in vite.config.ts. Every URL the page fetches goes through
 * here so it works under that prefix.
 */
export const BASE = import.meta.env.BASE_URL;

/** `api('trains')` → "/trains/api/trains". */
export const api = (path: string) => `${BASE}api/${path}`;
