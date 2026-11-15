import { ThrottlerStorageService } from '@nestjs/throttler';
import { BoundedThrottlerStorage, DEFAULT_THROTTLE_MAX_KEYS } from './bounded-throttler-storage';

/**
 * The bounded throttle storage: same answers as the stock @nestjs/throttler storage, but keys are
 * deleted once lapsed, total keys are capped, and no timer is armed per hit.
 */

const quietLogger = () => ({ warn: jest.fn() });

beforeEach(() => {
  jest.useFakeTimers({ now: new Date() });
});
afterEach(() => {
  jest.useRealTimers();
});

describe('semantics parity with the stock ThrottlerStorageService', () => {
  type Step = { advance: number; key: string; ttl: number; limit: number; block: number; name: string };

  async function runBoth(steps: Step[]) {
    const stock = new ThrottlerStorageService();
    const bounded = new BoundedThrottlerStorage({ logger: quietLogger() });
    const out: Array<{ i: number; stock: unknown; bounded: unknown }> = [];
    try {
      for (const [i, s] of steps.entries()) {
        if (s.advance) await jest.advanceTimersByTimeAsync(s.advance);
        const a = await stock.increment(s.key, s.ttl, s.limit, s.block, s.name);
        const b = await bounded.increment(s.key, s.ttl, s.limit, s.block, s.name);
        // timeToBlockExpire is only meaningful (and only read by the guard) while blocked
        const view = (r: typeof a) => ({ ...r, timeToBlockExpire: r.isBlocked ? r.timeToBlockExpire : 'n/a' });
        out.push({ i, stock: view(a), bounded: view(b) });
      }
    } finally {
      stock.onApplicationShutdown();
      bounded.onApplicationShutdown();
    }
    return out;
  }

  it('limit → block (the limit+1th hit) → Retry-After → reset after the block → sliding decay', async () => {
    const steps: Step[] = [];
    const base = { key: 'k', ttl: 60_000, limit: 5, block: 60_000, name: 'default' };
    for (let i = 0; i < 8; i += 1) steps.push({ ...base, advance: 1_000 });     // 5 ok, then blocked
    steps.push({ ...base, advance: 30_000 });                                     // still blocked
    steps.push({ ...base, advance: 31_000 });                                     // block lapsed → reset, hit 1
    for (let i = 0; i < 3; i += 1) steps.push({ ...base, advance: 10_000 });
    steps.push({ ...base, advance: 61_000 });                                     // all hits decayed
    const out = await runBoth(steps);
    for (const r of out) expect(r.bounded).toEqual(r.stock);
    expect(out.some((r) => (r.stock as { isBlocked: boolean }).isBlocked)).toBe(true);
  });

  it('randomised sequences (several keys / throttlers, custom block duration) match step for step', async () => {
    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
    const steps: Step[] = [];
    for (let i = 0; i < 600; i += 1) {
      const n = Math.floor(rnd() * 3);
      steps.push({
        advance: Math.floor(rnd() * 4_000),
        key: `key-${n}`,
        name: `t${n}`, // one key per throttler name (the stock storage's reset clears a whole throttler's timers)
        ttl: 20_000,
        limit: 4 + n,
        block: n === 2 ? 45_000 : 20_000,
      });
    }
    const out = await runBoth(steps);
    for (const r of out) expect({ i: r.i, ...(r.bounded as object) }).toEqual({ i: r.i, ...(r.stock as object) });
  });
});

describe('bounded memory', () => {
  it('arms NO per-hit timers — only its one sweep interval', async () => {
    const s = new BoundedThrottlerStorage({ logger: quietLogger() });
    expect(jest.getTimerCount()).toBe(1);
    for (let i = 0; i < 1_000; i += 1) await s.increment(`k${i % 10}`, 60_000, 50, 60_000, 'default');
    expect(jest.getTimerCount()).toBe(1);
    s.onApplicationShutdown();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('deletes a key once its window has lapsed (lazily, and via the periodic sweep)', async () => {
    const s = new BoundedThrottlerStorage({ sweepIntervalMs: 30_000, logger: quietLogger() });
    for (let i = 0; i < 1_000; i += 1) await s.increment(`k${i}`, 60_000, 10, 60_000, 'default');
    expect(s.size).toBe(1_000);
    jest.advanceTimersByTime(30_000);
    expect(s.size).toBe(1_000); // still live
    jest.advanceTimersByTime(30_000); // window over → the next sweep deletes them
    jest.advanceTimersByTime(30_000);
    expect(s.size).toBe(0);
    s.onApplicationShutdown();
  });

  it('keeps a BLOCKED key until its block lapses, even after its hits decayed', async () => {
    const s = new BoundedThrottlerStorage({ sweepIntervalMs: 10_000, logger: quietLogger() });
    for (let i = 0; i < 3; i += 1) await s.increment('k', 1_000, 2, 120_000, 'default');
    jest.advanceTimersByTime(60_000);
    expect(s.size).toBe(1);
    const r = await s.increment('k', 1_000, 2, 120_000, 'default');
    expect(r.isBlocked).toBe(true);
    expect(r.timeToBlockExpire).toBe(60);
    jest.advanceTimersByTime(70_000);
    expect(s.size).toBe(0);
    s.onApplicationShutdown();
  });

  it('enforces the key cap: 100k unique keys never exceed it; LRU evicted; one rate-limited warning', async () => {
    const logger = quietLogger();
    const s = new BoundedThrottlerStorage({ maxKeys: 1_000, logger });
    await s.increment('hot', 60_000, 1_000_000, 60_000, 'default');
    let maxSeen = 0;
    for (let i = 0; i < 100_000; i += 1) {
      await s.increment(`attacker-${i}`, 60_000, 10, 60_000, 'default');
      if (i % 100 === 0) await s.increment('hot', 60_000, 1_000_000, 60_000, 'default'); // stays recent
      maxSeen = Math.max(maxSeen, s.size);
    }
    expect(maxSeen).toBeLessThanOrEqual(1_000);
    expect(s.size).toBe(1_000);
    // the recently used key survived; the oldest attacker keys were evicted
    expect((await s.increment('hot', 60_000, 1_000_000, 60_000, 'default')).totalHits).toBe(1_002);
    expect((await s.increment('attacker-0', 60_000, 10, 60_000, 'default')).totalHits).toBe(1);
    expect(logger.warn).toHaveBeenCalledTimes(1); // all within one minute → one warning
    s.onApplicationShutdown();
  });

  it('at the cap, lapsed keys are swept before any live key is evicted', async () => {
    const logger = quietLogger();
    let t = 1_000_000;
    const s = new BoundedThrottlerStorage({ maxKeys: 100, logger, now: () => t });
    for (let i = 0; i < 100; i += 1) await s.increment(`old-${i}`, 1_000, 10, 1_000, 'default');
    t += 5_000; // they lapse (no sweep tick yet)
    await s.increment('new', 60_000, 10, 60_000, 'default');
    expect(s.size).toBe(1);
    expect(logger.warn).not.toHaveBeenCalled();
    s.onApplicationShutdown();
  });

  it('NEVER evicts a still-BLOCKED key: spraying new keys cannot clear an attacker\'s own block', async () => {
    const logger = quietLogger();
    const s = new BoundedThrottlerStorage({ maxKeys: 10, logger });
    for (let i = 0; i < 3; i += 1) await s.increment('attacker', 60_000, 2, 120_000, 'default');
    expect((await s.increment('attacker', 60_000, 2, 120_000, 'default')).isBlocked).toBe(true);
    // 'attacker' is now the OLDEST key; flood the cap with fresh keys
    for (let i = 0; i < 1_000; i += 1) await s.increment(`spray-${i}`, 60_000, 2, 120_000, 'default');
    expect(s.size).toBeLessThanOrEqual(10);
    const r = await s.increment('attacker', 60_000, 2, 120_000, 'default');
    expect(r.isBlocked).toBe(true);
    expect(r.timeToBlockExpire).toBe(120);
    s.onApplicationShutdown();
  });

  it('when only blocked keys remain at the cap, they are all kept (soft overflow, one rate-limited warning)', async () => {
    const logger = quietLogger();
    const s = new BoundedThrottlerStorage({ maxKeys: 5, logger });
    for (let k = 0; k < 8; k += 1) {
      for (let i = 0; i < 3; i += 1) await s.increment(`b-${k}`, 60_000, 1, 120_000, 'default');
    }
    expect(s.size).toBe(8); // > cap: blocked keys are never evicted
    for (let k = 0; k < 8; k += 1) {
      expect((await s.increment(`b-${k}`, 60_000, 1, 120_000, 'default')).isBlocked).toBe(true);
    }
    expect(logger.warn).toHaveBeenCalledTimes(1);
    // a fresh non-blocked key still gets in (overflow), and is evictable later
    expect((await s.increment('fresh', 60_000, 10, 60_000, 'default')).totalHits).toBe(1);
    expect(s.size).toBe(9);
    s.onApplicationShutdown();
  });
});

describe('monotonic clock', () => {
  it('a wall-clock jump does not extend (or end) a block — only elapsed monotonic time counts', async () => {
    let t = 50_000;
    const s = new BoundedThrottlerStorage({ logger: quietLogger(), now: () => t });
    for (let i = 0; i < 3; i += 1) await s.increment('k', 60_000, 2, 60_000, 'default');
    jest.setSystemTime(Date.now() - 3_600_000); // wall clock jumps back an hour
    t += 30_000;
    let r = await s.increment('k', 60_000, 2, 60_000, 'default');
    expect(r.isBlocked).toBe(true);
    expect(r.timeToBlockExpire).toBe(30);
    jest.setSystemTime(Date.now() + 7_200_000); // ...and forward two hours: still 30 s of block left
    r = await s.increment('k', 60_000, 2, 60_000, 'default');
    expect(r.timeToBlockExpire).toBe(30);
    t += 31_000; // the block lapses on the monotonic clock
    r = await s.increment('k', 60_000, 2, 60_000, 'default');
    expect(r.isBlocked).toBe(false);
    expect(r.totalHits).toBe(1);
    s.onApplicationShutdown();
  });

  it('defaults to a monotonic source (performance.now), not Date.now', async () => {
    const dateSpy = jest.spyOn(Date, 'now');
    const s = new BoundedThrottlerStorage({ logger: quietLogger() });
    dateSpy.mockClear();
    await s.increment('k', 60_000, 5, 60_000, 'default');
    s.sweep();
    expect(dateSpy).not.toHaveBeenCalled();
    dateSpy.mockRestore();
    s.onApplicationShutdown();
  });

  it('default cap is 200k keys', () => {
    expect(DEFAULT_THROTTLE_MAX_KEYS).toBe(200_000);
  });
});

describe('MORE correct than stock with many keys under one throttler name', () => {
  it('one key\'s block lapsing does not touch another key\'s count', async () => {
    const s = new BoundedThrottlerStorage({ logger: quietLogger() });
    for (let i = 0; i < 2; i += 1) await s.increment('a', 60_000, 1, 10_000, 'default'); // a blocked
    for (let i = 0; i < 3; i += 1) await s.increment('b', 60_000, 10, 10_000, 'default'); // b: 3 hits
    await jest.advanceTimersByTimeAsync(11_000);
    expect((await s.increment('a', 60_000, 1, 10_000, 'default')).isBlocked).toBe(false); // a reset
    expect((await s.increment('b', 60_000, 10, 10_000, 'default')).totalHits).toBe(4); // b untouched
    s.onApplicationShutdown();
  });
});
