import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { StorageService } from '../storage/storage.service';

/** Thrown when a render can't be served now: the queue is full, or the job exceeded its timeout. */
export class MediaRenderBusyError extends Error {
  override readonly name = 'MediaRenderBusyError';
  constructor(readonly reason: 'queue-full' | 'timeout') {
    super(`media render busy (${reason})`);
  }
}

export type RenderPriority = 'high' | 'low';

export interface LimiterOptions {
  /** Per-job wall-clock limit once RUNNING (queue wait not counted). Undefined = no timeout. */
  timeoutMs?: number;
  /** Max jobs WAITING per lane; beyond it `run` rejects at once (queue-full). Undefined = unbounded. */
  maxQueue?: { high: number; low: number };
}

/**
 * Small two-lane semaphore: at most `max` jobs run at once; waiting jobs start from the HIGH lane
 * first (full views a person just opened), then LOW (list thumbnails), FIFO within a lane.
 * In-process only (each Cloud Run instance bounds itself).
 *
 * - Queue cap per lane → `MediaRenderBusyError('queue-full')` immediately (the caller answers 503).
 * - Per-job timeout → `MediaRenderBusyError('timeout')` and the slot is RELEASED. The timed-out job
 *   itself can't be cancelled (jimp work is synchronous); it finishes in the background and its
 *   result is simply not awaited — so right after a timeout, briefly more than `max` jobs may be
 *   executing. Deliberate trade: one hung/slow job must not wedge the whole lane.
 */
export class ConcurrencyLimiter {
  private active = 0;
  private readonly queues: Record<RenderPriority, Array<() => void>> = { high: [], low: [] };

  constructor(private readonly max: number, private readonly opts: LimiterOptions = {}) {}

  /** Jobs waiting for a slot (not yet started), both lanes. */
  get pending(): number {
    return this.queues.high.length + this.queues.low.length;
  }

  async run<T>(job: () => Promise<T>, priority: RenderPriority = 'low'): Promise<T> {
    if (this.active >= this.max) {
      const cap = this.opts.maxQueue?.[priority];
      if (cap !== undefined && this.queues[priority].length >= cap) throw new MediaRenderBusyError('queue-full');
      // The finishing job hands its slot straight to us (active is NOT decremented in between), so a
      // newcomer can never grab the slot while we're waking up and push the count past `max`.
      await new Promise<void>((resolve) => this.queues[priority].push(resolve));
    } else {
      this.active++;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = job();
      if (this.opts.timeoutMs === undefined) return await work;
      work.catch(() => undefined); // a late rejection after a timeout must not go unhandled
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new MediaRenderBusyError('timeout')), this.opts.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      const next = this.queues.high.shift() ?? this.queues.low.shift();
      if (next) next();
      else this.active--;
    }
  }
}

/** DI token: optional limiter overrides (tests). */
export const MEDIA_VARIANT_LIMITER_OPTS = 'MEDIA_VARIANT_LIMITER_OPTS';

/** What a producer hands back: the bytes to serve, and whether they are a cacheable rendition. */
export interface ProducedVariant {
  bytes: Buffer;
  contentType: string;
  /** Inline-safe (else served as an attachment) — from the original's type. */
  inline: boolean;
  /** false for a FALLBACK (original served because it couldn't be rendered) — never cached. */
  store: boolean;
  /**
   * true when rendering was ATTEMPTED and failed (undecodable / refused decode-bomb / encode error):
   * remembered in the negative cache so the next views skip straight to the original.
   */
  failed?: boolean;
}

export interface ServedVariant {
  bytes: Buffer;
  contentType: string;
  inline: boolean;
  fromCache: boolean;
}

/** A stored rendition is only ever one of these (anything else in the slot is ignored). */
const CACHEABLE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/bmp', 'image/tiff']);

/**
 * Generate-once cache for derived media renditions (thumbnail / watermarked full view).
 *
 *  - Cache HIT: the stored rendition is read from StorageService and returned — no decode, no
 *    original download.
 *  - Cache MISS: the producer runs under a small CONCURRENCY LIMIT (jimp decode/encode is pure-JS,
 *    synchronous CPU on the event loop — measured ~1.3–1.8 s to decode a 2–12 MP JPEG; letting a
 *    50-row × 3-photo queue decode at once held dozens of full bitmaps in memory and starved every
 *    other request). Queued jobs hold no bitmap, and the event loop serves other requests between
 *    jobs. Full views run in a HIGH-priority lane ahead of queued thumbnails. Concurrent requests
 *    for the SAME rendition share one in-flight generation (single-flight).
 *  - Overload: a full lane queue or a render over RENDER_TIMEOUT_MS rejects with
 *    MediaRenderBusyError → the controller answers 503 + Retry-After (the platform's <img> retry
 *    re-requests once).
 *  - A FAILED render is remembered for FAILURE_TTL_MS (bounded), so an undecodable / refused image
 *    isn't re-attempted on every view.
 *  - The result is written back best-effort: a storage write failure is logged and the generated
 *    bytes are still served.
 *
 * Callers MUST authorize the caller against the ORIGINAL key before calling `getOrCreate` — this
 * service does no access control.
 */
@Injectable()
export class MediaVariantService {
  /**
   * Max renditions generated at once per instance. 2 lets one job's storage I/O overlap another's
   * CPU while bounding memory to ~2 decoded bitmaps (a 12 MP RGBA bitmap is ~48 MB).
   */
  static readonly MAX_CONCURRENT_RENDERS = 2;
  /** A running render taking longer than this is abandoned (503 to the waiters; slot freed). */
  static readonly RENDER_TIMEOUT_MS = 25_000;
  /** Waiting renders per lane before new ones fail fast with 503 (+ Retry-After). */
  static readonly MAX_QUEUE = { high: 50, low: 200 } as const;
  /** How long a failed render is remembered (the original is served without re-trying the decode). */
  static readonly FAILURE_TTL_MS = 10 * 60_000;
  /** Bound on remembered failures (oldest evicted). */
  static readonly FAILURE_MAX_ENTRIES = 1000;

  private readonly logger = new Logger(MediaVariantService.name);
  private readonly limiter: ConcurrencyLimiter;
  private readonly inflight = new Map<string, Promise<ServedVariant>>();
  /** derivedKey → expiry (ms epoch). Map insertion order = age, for eviction. */
  private readonly failures = new Map<string, number>();

  constructor(
    private readonly storage: StorageService,
    @Optional() @Inject(MEDIA_VARIANT_LIMITER_OPTS) limiterOpts?: LimiterOptions,
  ) {
    this.limiter = new ConcurrencyLimiter(MediaVariantService.MAX_CONCURRENT_RENDERS, {
      timeoutMs: MediaVariantService.RENDER_TIMEOUT_MS,
      maxQueue: { ...MediaVariantService.MAX_QUEUE },
      ...limiterOpts,
    });
  }

  /** True while a render of `derivedKey` failed within FAILURE_TTL_MS — serve the original instead. */
  recentlyFailed(derivedKey: string): boolean {
    const exp = this.failures.get(derivedKey);
    if (exp === undefined) return false;
    if (Date.now() >= exp) {
      this.failures.delete(derivedKey);
      return false;
    }
    return true;
  }

  rememberFailure(derivedKey: string): void {
    this.failures.delete(derivedKey); // re-insert → newest
    this.failures.set(derivedKey, Date.now() + MediaVariantService.FAILURE_TTL_MS);
    while (this.failures.size > MediaVariantService.FAILURE_MAX_ENTRIES) {
      const oldest = this.failures.keys().next().value as string;
      this.failures.delete(oldest);
    }
  }

  get failureCount(): number {
    return this.failures.size;
  }

  /**
   * Serve `derivedKey` from storage, or generate it ONCE via `produce` (bounded + single-flight).
   * `priority: 'high'` for a full view a person opened, `'low'` (default) for list thumbnails.
   * Rejects with MediaRenderBusyError when the lane's queue is full or the render times out.
   */
  async getOrCreate(
    derivedKey: string,
    produce: () => Promise<ProducedVariant>,
    priority: RenderPriority = 'low',
  ): Promise<ServedVariant> {
    const shared = this.inflight.get(derivedKey);
    if (shared) return shared;

    const cached = await this.readCached(derivedKey);
    if (cached) return cached;

    // Re-check after the await: another request may have started generating meanwhile.
    const raced = this.inflight.get(derivedKey);
    if (raced) return raced;

    const job = this.limiter
      .run(async () => {
        const out = await produce();
        if (out.failed) this.rememberFailure(derivedKey);
        if (out.store) await this.writeCached(derivedKey, out);
        return { bytes: out.bytes, contentType: out.contentType, inline: out.inline, fromCache: false };
      }, priority)
      .finally(() => this.inflight.delete(derivedKey));
    this.inflight.set(derivedKey, job);
    return job;
  }

  private async readCached(derivedKey: string): Promise<ServedVariant | null> {
    try {
      const got = await this.storage.readIfExists(derivedKey);
      if (!got) return null;
      const type = (got.contentType || '').toLowerCase();
      if (!CACHEABLE_TYPES.has(type)) {
        this.logger.warn(`media variant ${derivedKey}: unexpected stored type "${type}" — regenerating`);
        return null;
      }
      return { bytes: got.bytes, contentType: type, inline: true, fromCache: true };
    } catch (err) {
      // A cache READ failure must not fail the view — fall through to regenerate.
      this.logger.warn(`media variant ${derivedKey}: cache read failed (${(err as Error).message}) — regenerating`);
      return null;
    }
  }

  private async writeCached(derivedKey: string, out: ProducedVariant): Promise<void> {
    try {
      await this.storage.uploadFile(out.bytes, derivedKey, out.contentType);
    } catch (err) {
      this.logger.warn(`media variant ${derivedKey}: cache write failed (${(err as Error).message}) — served uncached`);
    }
  }
}
