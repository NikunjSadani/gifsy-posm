import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';

/** The record shape `ThrottlerStorage.increment` must resolve to (mirrors @nestjs/throttler's). */
export type BoundedThrottlerRecord = {
  totalHits: number;
  /** Seconds until the reporting window resets (X-RateLimit-Reset). */
  timeToExpire: number;
  isBlocked: boolean;
  /** Seconds until the block lifts (Retry-After). Only meaningful while `isBlocked`. */
  timeToBlockExpire: number;
};

/** Hard ceiling on tracked NON-BLOCKED keys (each key = one route × throttler × tracker bucket). */
export const DEFAULT_THROTTLE_MAX_KEYS = 200_000;
/** How often the background sweep deletes expired keys. */
export const DEFAULT_THROTTLE_SWEEP_MS = 60_000;
/** At most one eviction / overflow warning per this window (the count since the last warning is reported). */
const EVICTION_WARN_EVERY_MS = 60_000;
/** When the cap is hit, an inline sweep runs at most this often before falling back to LRU eviction. */
const INLINE_SWEEP_MIN_GAP_MS = 1_000;

type Entry = {
  /** Monotonic timestamps (ms) of COUNTED hits, ascending; live ones start at `head`. */
  hits: number[];
  head: number;
  /** The ttl (ms) the latest hit was counted with — a hit counts while `ts + ttl > now`. */
  ttl: number;
  /** Reporting window end (ms) — the X-RateLimit-Reset value, exactly as the stock storage keeps it. */
  expiresAt: number;
  blockExpiresAt: number;
  isBlocked: boolean;
};

export type BoundedThrottlerStorageOptions = {
  maxKeys?: number;
  sweepIntervalMs?: number;
  logger?: Pick<Logger, 'warn'>;
  /** Monotonic millisecond clock (tests inject a fake). Default `performance.now()`. */
  now?: () => number;
};

/**
 * In-memory `ThrottlerStorage` with BOUNDED memory and NO per-hit timers.
 *
 * WHY (audit 2026-11-15, verified against @nestjs/throttler's `ThrottlerStorageService`): the stock
 * storage never deletes a key (it only decrements counts) and arms one `setTimeout` per hit whose
 * callback does an O(n) `filter` over one array per throttler. Our buckets are per email (login) and
 * per refresh-token hash — both attacker-chosen on a public endpoint — so random emails/tokens grew
 * memory without bound and made every expiring hit O(total hits).
 *
 * SEMANTICS — identical to the stock storage PER KEY (pinned by a side-by-side parity test that runs
 * one key per throttler name):
 *  - sliding window: a hit counts for `ttl` ms after it was made (stock: a timer decrements it);
 *  - a hit is only counted while NOT blocked; when the count exceeds `limit` the key is blocked for
 *    `blockDuration` ms (that request is the first 429);
 *  - the first request after the block lapses clears the count and is counted as hit 1;
 *  - `timeToExpire` / `timeToBlockExpire` are SECONDS (`Math.ceil`), `timeToExpire` from a fixed
 *    reporting window that restarts on the first request after it lapses.
 * With MANY keys under one throttler name this storage is MORE correct than the stock one: stock's
 * `resetBlockdRequest` clears every pending timer for that throttler NAME when any one key's block
 * lapses (so other keys' hits stop decaying), whereas here each key is fully independent. Entries are
 * also keyed per (throttler name, key) so two throttlers can never share a block flag.
 *
 * CLOCK: all windows and blocks run on a MONOTONIC clock (`performance.now()`), so a wall-clock jump
 * (NTP step, VM resume) can neither extend nor cut short a block. Returned values are still seconds.
 *
 * MEMORY: a key is deleted once its window, reporting window and any block have all lapsed — lazily on
 * access and by a periodic sweep (an `unref()`'d interval, so it never holds the process open).
 * Non-blocked keys are hard-capped ({@link DEFAULT_THROTTLE_MAX_KEYS} total keys); at the cap an inline
 * sweep runs (rate limited), then the LEAST-RECENTLY-USED NON-BLOCKED key is evicted. A key whose block
 * is still active is NEVER evicted — otherwise an attacker could clear their own block by spraying new
 * keys. If only blocked keys remain, the new key is admitted anyway (a soft overflow); blocked keys are
 * bounded by the number of distinct identities actually throttled (each needs `limit + 1` real requests
 * within the window, themselves bounded by the per-IP backstops) and are freed when their block lapses.
 * Evictions and overflows each log a rate-limited warning. Per key, at most `limit + 1` timestamps are
 * held (blocked hits are not counted).
 *
 * Single-process only (like the stock storage) — each API instance counts on its own.
 */
export class BoundedThrottlerStorage implements ThrottlerStorage, OnApplicationShutdown {
  /** Non-blocked keys. Map insertion order = recency (a touched key is re-inserted at the end) → first = LRU. */
  private readonly entries = new Map<string, Entry>();
  /** Keys whose block was active when last stored — never evicted (moved back by the sweep once lapsed). */
  private readonly blocked = new Map<string, Entry>();
  private readonly maxKeys: number;
  private readonly logger: Pick<Logger, 'warn'>;
  private readonly clock: () => number;
  private sweepTimer: ReturnType<typeof setInterval> | null;
  private lastInlineSweep = -Infinity;
  private evictedSinceWarn = 0;
  private overflowSinceWarn = 0;
  private lastWarnAt = -Infinity;

  constructor(opts: BoundedThrottlerStorageOptions = {}) {
    this.maxKeys = Math.max(1, Math.floor(opts.maxKeys ?? DEFAULT_THROTTLE_MAX_KEYS));
    this.logger = opts.logger ?? new Logger('ThrottlerStorage');
    // the GLOBAL performance (Node ≥16) — monotonic; jest's modern fake timers fake it too
    this.clock = opts.now ?? (() => globalThis.performance.now());
    const every = opts.sweepIntervalMs ?? DEFAULT_THROTTLE_SWEEP_MS;
    this.sweepTimer = setInterval(() => this.sweep(), every);
    this.sweepTimer.unref?.();
  }

  /** Number of tracked keys, blocked included (for tests / diagnostics). */
  get size(): number {
    return this.entries.size + this.blocked.size;
  }

  /** True once {@link onApplicationShutdown} has stopped the sweep. */
  get isShutDown(): boolean {
    return this.sweepTimer === null;
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<BoundedThrottlerRecord> {
    const now = this.clock();
    const id = `${throttlerName}\u0000${key}`;

    let e = this.entries.get(id) ?? this.blocked.get(id);
    if (e) {
      this.entries.delete(id); // re-inserted below → most recently used
      this.blocked.delete(id);
      prune(e, now);
      if (isDead(e, now)) e = undefined; // fully lapsed = a fresh key (exactly what the stock storage computes)
    }
    if (!e) {
      this.makeRoom(now);
      e = { hits: [], head: 0, ttl, expiresAt: now + ttl, blockExpiresAt: 0, isBlocked: false };
    }
    e.ttl = ttl;

    let timeToExpire = secondsUntil(e.expiresAt, now);
    if (timeToExpire <= 0) {
      e.expiresAt = now + ttl;
      timeToExpire = secondsUntil(e.expiresAt, now);
    }

    if (!e.isBlocked) e.hits.push(now);
    if (count(e) > limit && !e.isBlocked) {
      e.isBlocked = true;
      e.blockExpiresAt = now + blockDuration;
    }

    const timeToBlockExpire = secondsUntil(e.blockExpiresAt, now);
    if (timeToBlockExpire <= 0 && e.isBlocked) {
      // block lapsed → reset the count, and this request is hit 1
      e.isBlocked = false;
      e.hits = [now];
      e.head = 0;
    }

    (blockActive(e, now) ? this.blocked : this.entries).set(id, e);
    return { totalHits: count(e), timeToExpire, isBlocked: e.isBlocked, timeToBlockExpire };
  }

  /**
   * Delete every fully-lapsed key, and move keys whose block lapsed back into the evictable set.
   * O(keys); run by the interval and (rate-limited) at the cap.
   */
  sweep(now: number = this.clock()): void {
    for (const [id, e] of this.entries) {
      prune(e, now);
      if (isDead(e, now)) this.entries.delete(id);
    }
    for (const [id, e] of this.blocked) {
      prune(e, now);
      if (isDead(e, now)) this.blocked.delete(id);
      else if (!blockActive(e, now)) {
        this.blocked.delete(id);
        this.entries.set(id, e);
      }
    }
  }

  onApplicationShutdown(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  private makeRoom(now: number): void {
    if (this.size < this.maxKeys) return;
    if (now - this.lastInlineSweep >= INLINE_SWEEP_MIN_GAP_MS) {
      this.lastInlineSweep = now;
      this.sweep(now);
    }
    // evict the LRU NON-blocked key(s) — a blocked key is never evicted
    while (this.size >= this.maxKeys) {
      const lru = this.entries.keys().next();
      if (lru.done) break;
      this.entries.delete(lru.value);
      this.evictedSinceWarn += 1;
    }
    if (this.size >= this.maxKeys) this.overflowSinceWarn += 1; // only blocked keys left → soft overflow
    if ((this.evictedSinceWarn > 0 || this.overflowSinceWarn > 0) && now - this.lastWarnAt >= EVICTION_WARN_EVERY_MS) {
      const parts: string[] = [];
      if (this.evictedSinceWarn > 0) parts.push(`evicted ${this.evictedSinceWarn} least-recently-used key(s)`);
      if (this.overflowSinceWarn > 0) {
        parts.push(
          `admitted ${this.overflowSinceWarn} key(s) over the cap because ${this.blocked.size} still-blocked ` +
            'key(s) are never evicted',
        );
      }
      this.logger.warn(
        `Throttle storage at its ${this.maxKeys}-key cap: ${parts.join('; ')} — likely a flood of unique emails/tokens.`,
      );
      this.lastWarnAt = now;
      this.evictedSinceWarn = 0;
      this.overflowSinceWarn = 0;
    }
  }
}

function secondsUntil(at: number, now: number): number {
  return Math.ceil((at - now) / 1000);
}

function count(e: Entry): number {
  return e.hits.length - e.head;
}

function blockActive(e: Entry, now: number): boolean {
  return e.isBlocked && e.blockExpiresAt > now;
}

/** Drop hits whose window has lapsed; compact the array once most of it is dead. */
function prune(e: Entry, now: number): void {
  const { hits, ttl } = e;
  let h = e.head;
  while (h < hits.length && hits[h] + ttl <= now) h += 1;
  if (h === hits.length) {
    e.hits = [];
    e.head = 0;
  } else if (h > 32 && h * 2 > hits.length) {
    e.hits = hits.slice(h);
    e.head = 0;
  } else {
    e.head = h;
  }
}

/** No live hits, reporting window over, not (still) blocked → indistinguishable from a fresh key. */
function isDead(e: Entry, now: number): boolean {
  return count(e) === 0 && e.expiresAt <= now && (!e.isBlocked || e.blockExpiresAt <= now);
}
