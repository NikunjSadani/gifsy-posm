import type { NextFunction, Request, Response } from 'express';

/**
 * Default caching policy for EVERY API response: `Cache-Control: private, no-store` + `Pragma:
 * no-cache`. The API sits behind the shared Cloudflare proxy, and every route is auth-gated: a shared
 * (edge) cache must never store a response — above all a FILE download (payment report xlsx, rate
 * template, outlet-execution xlsx/pptx, drill-down / records xlsx), which Cloudflare caches by file
 * extension and could then serve without a login (the Loyaltybase incident of 2026-12-03).
 *
 * Set BEFORE the route runs, so a route may still override it with something equally private — e.g.
 * `GET /media/view` keeps `private, max-age=300` (browser-only reuse of an auth-gated photo; never
 * `public`).
 */
export const NO_STORE_CACHE_CONTROL = 'private, no-store';

export function noStoreMiddleware(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', NO_STORE_CACHE_CONTROL);
  res.setHeader('Pragma', 'no-cache');
  next();
}
