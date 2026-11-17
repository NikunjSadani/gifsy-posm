import { ConcurrencyLimiter, MediaVariantService } from './media-variant.service';
import type { StorageService } from '../storage/storage.service';

const DKEY = 'posm-media-derived/c1/abc/thumb400-v3-0123456789abcdef';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setImmediate(r));

function makeStorage(cached: Record<string, { bytes: Buffer; contentType: string }> = {}) {
  const storage = {
    readIfExists: jest.fn(async (k: string) => cached[k] ?? null),
    uploadFile: jest.fn(async (bytes: Buffer, k: string, contentType: string) => {
      cached[k] = { bytes, contentType };
      return `x://${k}`;
    }),
  };
  return { storage, cached };
}

describe('ConcurrencyLimiter', () => {
  it('runs at most `max` jobs at once and queues the rest FIFO', async () => {
    const lim = new ConcurrencyLimiter(2);
    const gates = [deferred<void>(), deferred<void>(), deferred<void>(), deferred<void>()];
    const started: number[] = [];
    let running = 0;
    let peak = 0;
    const jobs = gates.map((g, i) => lim.run(async () => {
      started.push(i);
      running++;
      peak = Math.max(peak, running);
      await g.promise;
      running--;
      return i;
    }));
    await tick();
    expect(started).toEqual([0, 1]);
    expect(lim.pending).toBe(2);
    gates[0].resolve();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    gates[1].resolve(); gates[2].resolve(); gates[3].resolve();
    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3]);
    expect(peak).toBe(2);
  });

  it('a newcomer arriving while a queued job is being woken cannot exceed `max`', async () => {
    const lim = new ConcurrencyLimiter(1);
    let running = 0;
    let peak = 0;
    const job = () => lim.run(async () => {
      running++;
      peak = Math.max(peak, running);
      await tick();
      running--;
    });
    const a = job();
    const b = job(); // queued
    await tick();
    const c = job(); // arrives around the a→b handoff
    await Promise.all([a, b, c]);
    expect(peak).toBe(1);
  });

  it('releases the slot when a job throws', async () => {
    const lim = new ConcurrencyLimiter(1);
    await expect(lim.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(lim.run(async () => 7)).resolves.toBe(7);
  });
});

describe('MediaVariantService', () => {
  it('cache MISS: produces once, stores the variant, returns it', async () => {
    const { storage } = makeStorage();
    const svc = new MediaVariantService(storage as unknown as StorageService);
    const produce = jest.fn(async () => ({ bytes: Buffer.from('thumb'), contentType: 'image/jpeg', inline: true, store: true }));

    const out = await svc.getOrCreate(DKEY, produce);

    expect(out).toEqual({ bytes: Buffer.from('thumb'), contentType: 'image/jpeg', inline: true, fromCache: false });
    expect(produce).toHaveBeenCalledTimes(1);
    expect(storage.uploadFile).toHaveBeenCalledWith(Buffer.from('thumb'), DKEY, 'image/jpeg');
  });

  it('cache HIT: serves the stored bytes and NEVER calls the generator', async () => {
    const { storage } = makeStorage({ [DKEY]: { bytes: Buffer.from('stored'), contentType: 'image/jpeg' } });
    const svc = new MediaVariantService(storage as unknown as StorageService);
    const produce = jest.fn();

    const out = await svc.getOrCreate(DKEY, produce);

    expect(out).toEqual({ bytes: Buffer.from('stored'), contentType: 'image/jpeg', inline: true, fromCache: true });
    expect(produce).not.toHaveBeenCalled();
  });

  it('second request after a miss is served from the cache (generator called once in total)', async () => {
    const { storage } = makeStorage();
    const svc = new MediaVariantService(storage as unknown as StorageService);
    const produce = jest.fn(async () => ({ bytes: Buffer.from('v'), contentType: 'image/jpeg', inline: true, store: true }));
    await svc.getOrCreate(DKEY, produce);
    const second = await svc.getOrCreate(DKEY, produce);
    expect(second.fromCache).toBe(true);
    expect(produce).toHaveBeenCalledTimes(1);
  });

  it('a stored object that is not an image type is ignored (treated as a miss, regenerated)', async () => {
    const { storage } = makeStorage({ [DKEY]: { bytes: Buffer.from('<html>'), contentType: 'text/html' } });
    const svc = new MediaVariantService(storage as unknown as StorageService);
    const produce = jest.fn(async () => ({ bytes: Buffer.from('v'), contentType: 'image/jpeg', inline: true, store: true }));
    const out = await svc.getOrCreate(DKEY, produce);
    expect(out.fromCache).toBe(false);
    expect(produce).toHaveBeenCalledTimes(1);
  });

  it('a fallback result (store:false — undecodable original) is served but NOT cached', async () => {
    const { storage } = makeStorage();
    const svc = new MediaVariantService(storage as unknown as StorageService);
    const out = await svc.getOrCreate(DKEY, async () => ({ bytes: Buffer.from('orig'), contentType: 'image/webp', inline: true, store: false }));
    expect(out.bytes).toEqual(Buffer.from('orig'));
    expect(storage.uploadFile).not.toHaveBeenCalled();
  });

  it('a cache WRITE failure does not fail the request (bytes still served, warning logged)', async () => {
    const { storage } = makeStorage();
    storage.uploadFile.mockRejectedValueOnce(new Error('gcs 503'));
    const svc = new MediaVariantService(storage as unknown as StorageService);
    const warn = jest.spyOn((svc as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
    const out = await svc.getOrCreate(DKEY, async () => ({ bytes: Buffer.from('v'), contentType: 'image/jpeg', inline: true, store: true }));
    expect(out.bytes).toEqual(Buffer.from('v'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gcs 503'));
  });

  it('single-flight: concurrent requests for the SAME variant share one generation', async () => {
    const { storage } = makeStorage();
    const svc = new MediaVariantService(storage as unknown as StorageService);
    const gate = deferred<void>();
    const produce = jest.fn(async () => {
      await gate.promise;
      return { bytes: Buffer.from('v'), contentType: 'image/jpeg', inline: true, store: true };
    });
    const all = Promise.all([1, 2, 3, 4, 5].map(() => svc.getOrCreate(DKEY, produce)));
    await tick();
    gate.resolve();
    const outs = await all;
    expect(produce).toHaveBeenCalledTimes(1);
    expect(outs.every((o) => o.bytes.equals(Buffer.from('v')))).toBe(true);
    expect(storage.uploadFile).toHaveBeenCalledTimes(1);
  });

  it('single-flight: a generation error reaches every waiter, and the next request retries', async () => {
    const { storage } = makeStorage();
    const svc = new MediaVariantService(storage as unknown as StorageService);
    const produce = jest.fn().mockRejectedValueOnce(new Error('gone'))
      .mockResolvedValue({ bytes: Buffer.from('v'), contentType: 'image/jpeg', inline: true, store: true });
    const results = await Promise.allSettled([svc.getOrCreate(DKEY, produce), svc.getOrCreate(DKEY, produce)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    await expect(svc.getOrCreate(DKEY, produce)).resolves.toMatchObject({ fromCache: false });
    expect(produce).toHaveBeenCalledTimes(2);
  });

  it('bounds concurrent generation of DIFFERENT variants to the limiter size', async () => {
    const { storage } = makeStorage();
    const svc = new MediaVariantService(storage as unknown as StorageService);
    let running = 0;
    let peak = 0;
    const gate = deferred<void>();
    const produce = async () => {
      running++;
      peak = Math.max(peak, running);
      await gate.promise;
      running--;
      return { bytes: Buffer.from('v'), contentType: 'image/jpeg', inline: true, store: true };
    };
    const all = Promise.all(Array.from({ length: 10 }, (_, i) => svc.getOrCreate(`${DKEY}-${i}`, produce)));
    await tick(); await tick();
    expect(peak).toBe(MediaVariantService.MAX_CONCURRENT_RENDERS);
    gate.resolve();
    await all;
    expect(peak).toBe(MediaVariantService.MAX_CONCURRENT_RENDERS);
  });
});

describe('ConcurrencyLimiter — timeout, queue cap, priority', () => {
  it('a job exceeding the timeout REJECTS with MediaRenderBusyError(timeout) and FREES its slot', async () => {
    const lim = new ConcurrencyLimiter(1, { timeoutMs: 30 });
    const never = deferred<void>();
    const hung = lim.run(() => never.promise);
    const next = lim.run(async () => 'ran');
    await expect(hung).rejects.toMatchObject({ name: 'MediaRenderBusyError', reason: 'timeout' });
    await expect(next).resolves.toBe('ran'); // the slot was released despite the hung job
  });

  it('when the queue is full, a new job fails FAST with MediaRenderBusyError(queue-full)', async () => {
    const lim = new ConcurrencyLimiter(1, { maxQueue: { high: 1, low: 2 } });
    const gate = deferred<void>();
    const running = lim.run(() => gate.promise);
    const q1 = lim.run(async () => 1);
    const q2 = lim.run(async () => 2);
    await expect(lim.run(async () => 3)).rejects.toMatchObject({ name: 'MediaRenderBusyError', reason: 'queue-full' });
    // the HIGH lane has its own (separate) cap
    const h1 = lim.run(async () => 'h', 'high');
    await expect(lim.run(async () => 'h2', 'high')).rejects.toMatchObject({ reason: 'queue-full' });
    gate.resolve();
    await expect(Promise.all([running, q1, q2, h1])).resolves.toEqual([undefined, 1, 2, 'h']);
  });

  it('HIGH-priority jobs (full views) run before queued LOW (thumbnail) jobs', async () => {
    const lim = new ConcurrencyLimiter(1);
    const gate = deferred<void>();
    const order: string[] = [];
    const first = lim.run(() => gate.promise);
    const lows = [1, 2, 3].map((i) => lim.run(async () => { order.push(`low${i}`); }, 'low'));
    const high = lim.run(async () => { order.push('high'); }, 'high');
    gate.resolve();
    await Promise.all([first, ...lows, high]);
    expect(order).toEqual(['high', 'low1', 'low2', 'low3']);
  });
});

describe('MediaVariantService — failure memory + busy', () => {
  afterEach(() => jest.restoreAllMocks());

  it('a FAILED render is remembered (negative cache) for ~10 min, then forgotten', () => {
    const { storage } = makeStorage();
    const svc = new MediaVariantService(storage as unknown as StorageService);
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    svc.rememberFailure(DKEY);
    expect(svc.recentlyFailed(DKEY)).toBe(true);
    now += MediaVariantService.FAILURE_TTL_MS - 1;
    expect(svc.recentlyFailed(DKEY)).toBe(true);
    now += 2;
    expect(svc.recentlyFailed(DKEY)).toBe(false);
  });

  it('getOrCreate records a failure when the producer reports failed:true (not for a plain non-image)', async () => {
    const { storage } = makeStorage();
    const svc = new MediaVariantService(storage as unknown as StorageService);
    await svc.getOrCreate(DKEY, async () => ({ bytes: Buffer.from('o'), contentType: 'image/webp', inline: true, store: false, failed: true }));
    await svc.getOrCreate(`${DKEY}-pdf`, async () => ({ bytes: Buffer.from('%PDF'), contentType: 'application/pdf', inline: true, store: false }));
    expect(svc.recentlyFailed(DKEY)).toBe(true);
    expect(svc.recentlyFailed(`${DKEY}-pdf`)).toBe(false);
  });

  it('the negative cache is BOUNDED (oldest entries evicted)', () => {
    const { storage } = makeStorage();
    const svc = new MediaVariantService(storage as unknown as StorageService);
    for (let i = 0; i < MediaVariantService.FAILURE_MAX_ENTRIES + 5; i++) svc.rememberFailure(`k${i}`);
    expect(svc.recentlyFailed('k0')).toBe(false);
    expect(svc.recentlyFailed(`k${MediaVariantService.FAILURE_MAX_ENTRIES + 4}`)).toBe(true);
    expect(svc.failureCount).toBe(MediaVariantService.FAILURE_MAX_ENTRIES);
  });

  it('a render timeout rejects every single-flight waiter AND clears the in-flight entry (next request retries)', async () => {
    const { storage } = makeStorage();
    const svc = new MediaVariantService(storage as unknown as StorageService, { timeoutMs: 20 });
    const never = deferred<never>();
    const results = await Promise.allSettled([svc.getOrCreate(DKEY, () => never.promise), svc.getOrCreate(DKEY, () => never.promise)]);
    expect(results.every((r) => r.status === 'rejected' && (r.reason as { reason: string }).reason === 'timeout')).toBe(true);
    await expect(
      svc.getOrCreate(DKEY, async () => ({ bytes: Buffer.from('v'), contentType: 'image/jpeg', inline: true, store: true })),
    ).resolves.toMatchObject({ fromCache: false });
  });
});
