import { describe, it, expect, vi, afterEach } from 'vitest';
import { api, TOO_MANY_REQUESTS_MESSAGE } from '@/lib/api-client';

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(status: number, body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      statusText: 'Too Many Requests',
      json: async () => body,
    }),
  );
}

describe('api client — 429 rate limit', () => {
  it('maps a 429 to the friendly message (never the raw ThrottlerException text)', async () => {
    stubFetch(429, { success: false, error: 'ThrottlerException: Too Many Requests' });
    const res = await api.get('/api/sites');
    expect(res).toEqual({ success: false, error: TOO_MANY_REQUESTS_MESSAGE, status: 429 });
    expect(TOO_MANY_REQUESTS_MESSAGE).not.toMatch(/Throttler/);
  });

  it('a 429 with no JSON body still gets the friendly message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 429, statusText: 'Too Many Requests', json: async () => { throw new Error('no body'); } }),
    );
    const res = await api.get('/api/sites');
    expect(res).toEqual({ success: false, error: TOO_MANY_REQUESTS_MESSAGE, status: 429 });
  });

  it('api.get forwards an AbortSignal to fetch (and a plain get sends none)', async () => {
    stubFetch(200, { success: true, data: {} });
    const ctrl = new AbortController();
    await api.get('/api/sites', { signal: ctrl.signal });
    await api.get('/api/sites');
    const calls = (fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls;
    expect(calls[0][1].signal).toBe(ctrl.signal);
    expect(calls[1][1].signal).toBeUndefined();
  });

  it('other errors keep the server message', async () => {
    stubFetch(400, { success: false, error: 'near must be "<lat>,<lng>"' });
    const res = await api.get('/api/sites');
    expect(res).toEqual({ success: false, error: 'near must be "<lat>,<lng>"', status: 400 });
  });
});
