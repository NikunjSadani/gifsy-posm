import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';

/**
 * App-side CUID (v1) generator — the SAME id format Prisma writes for `@default(cuid())`.
 *
 * Prisma 7's client engine generates `cuid()` defaults in JS with `@bugsnag/cuid` (cuid v1):
 *   'c' + timestamp(base36) + counter(4, base36) + fingerprint(4) + random(8, base36)
 * e.g. `cmhy0b8xk0000abcd1234wxyz` (25 chars, matches `/^c[a-z0-9]{20,32}$/`). Rows we insert with raw
 * SQL (the bulk outlet save) need an id up-front, so we mint it here in the identical shape instead of
 * adding a dependency (a new npm import not in package.json passes the gates but crashes on boot).
 * Randomness comes from node:crypto (stronger than the library's Math.random), the rest is identical.
 */
const BASE = 36;
const BLOCK = 4;
const DISCRETE = BASE ** BLOCK; // 1,679,616

let counter = 0;

function pad(s: string, size: number): string {
  const p = '000000000' + s;
  return p.slice(p.length - size);
}

/** 2-char pid block + 2-char hostname block — the library's node fingerprint. */
const FINGERPRINT = (() => {
  const pid = pad((process.pid ?? 0).toString(BASE), 2);
  const host = hostname() || 'host';
  let acc = host.length + BASE;
  for (let i = 0; i < host.length; i++) acc += host.charCodeAt(i);
  return pid + pad(acc.toString(BASE), 2);
})();

function randomBlock(): string {
  return pad((randomBytes(4).readUInt32BE(0) % DISCRETE).toString(BASE), BLOCK);
}

export function cuid(): string {
  counter = counter < DISCRETE ? counter : 0;
  const c = pad((counter++).toString(BASE), BLOCK);
  return 'c' + Date.now().toString(BASE) + c + FINGERPRINT + randomBlock() + randomBlock();
}

/** Same check Prisma's cuid library uses. */
export function isCuid(v: unknown): v is string {
  return typeof v === 'string' && /^c[a-z0-9]{20,32}$/.test(v);
}
