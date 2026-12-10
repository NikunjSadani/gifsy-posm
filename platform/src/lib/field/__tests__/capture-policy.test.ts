import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const { apiGet } = vi.hoisted(() => ({ apiGet: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api: { get: (u: string) => apiGet(u) } }));

import {
  acceptAccuracyFor,
  loadFieldCapturePolicy,
  useFieldAcceptAccuracyM,
  FIELD_CAPTURE_POLICY_URL,
  FIELD_POLICY_TTL_MS,
  __resetFieldCapturePolicyForTests,
} from '@/lib/field/capture-policy';
import { GEO_ACCEPT_ACCURACY_M } from '@/lib/field/geo';

beforeEach(() => {
  __resetFieldCapturePolicyForTests();
  apiGet.mockReset();
});

describe('acceptAccuracyFor — never looser than the tenant cap or 50 m', () => {
  it('uses min(50 m, tenant cap) — including caps below 20 m', () => {
    expect(acceptAccuracyFor({ geoFenceEnabled: true, maxAccuracyMeters: 30 })).toBe(30);
    expect(acceptAccuracyFor({ geoFenceEnabled: true, maxAccuracyMeters: 100 })).toBe(GEO_ACCEPT_ACCURACY_M);
    expect(acceptAccuracyFor({ geoFenceEnabled: true, maxAccuracyMeters: 10 })).toBe(10);
    expect(acceptAccuracyFor({ geoFenceEnabled: false, maxAccuracyMeters: 1 })).toBe(1);
  });
  it('an unknown / malformed policy → null (no instant accept at all — never a guessed threshold)', () => {
    expect(acceptAccuracyFor(null)).toBeNull();
    expect(acceptAccuracyFor({ geoFenceEnabled: true, maxAccuracyMeters: NaN })).toBeNull();
    expect(acceptAccuracyFor({ geoFenceEnabled: true, maxAccuracyMeters: 0 })).toBeNull();
  });
});

describe('loadFieldCapturePolicy — one request at a time, shared by every card', () => {
  it('calls the read-only field endpoint ONCE for many concurrent callers', async () => {
    apiGet.mockResolvedValue({ success: true, data: { geoFenceEnabled: true, maxAccuracyMeters: 40 } });
    const results = await Promise.all([loadFieldCapturePolicy(), loadFieldCapturePolicy(), loadFieldCapturePolicy()]);
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(apiGet).toHaveBeenCalledWith(FIELD_CAPTURE_POLICY_URL);
    expect(FIELD_CAPTURE_POLICY_URL).toBe('/api/settings/capture/field');
    for (const r of results) expect(r).toEqual({ geoFenceEnabled: true, maxAccuracyMeters: 40 });
    await loadFieldCapturePolicy();
    expect(apiGet).toHaveBeenCalledTimes(1);
  });

  it('a failed fetch resolves null and is retried by the next caller (not cached)', async () => {
    apiGet.mockResolvedValueOnce({ success: false, error: 'boom', status: 500 });
    expect(await loadFieldCapturePolicy()).toBeNull();
    apiGet.mockResolvedValueOnce({ success: true, data: { geoFenceEnabled: false, maxAccuracyMeters: 25 } });
    expect(await loadFieldCapturePolicy()).toEqual({ geoFenceEnabled: false, maxAccuracyMeters: 25 });
    expect(apiGet).toHaveBeenCalledTimes(2);
  });

  it('re-fetches after the 60 s TTL (next capture-screen mount), not before', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(FIELD_POLICY_TTL_MS).toBe(60_000);
    apiGet.mockResolvedValueOnce({ success: true, data: { geoFenceEnabled: true, maxAccuracyMeters: 40 } });
    expect(await loadFieldCapturePolicy()).toEqual({ geoFenceEnabled: true, maxAccuracyMeters: 40 });
    now.mockReturnValue(1_000_000 + FIELD_POLICY_TTL_MS - 1);
    await loadFieldCapturePolicy();
    expect(apiGet).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + FIELD_POLICY_TTL_MS + 1);
    apiGet.mockResolvedValueOnce({ success: true, data: { geoFenceEnabled: true, maxAccuracyMeters: 15 } });
    expect(await loadFieldCapturePolicy()).toEqual({ geoFenceEnabled: true, maxAccuracyMeters: 15 });
    expect(apiGet).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it('an expired cache still makes only ONE request for concurrent callers', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
    apiGet.mockResolvedValue({ success: true, data: { geoFenceEnabled: false, maxAccuracyMeters: 30 } });
    await loadFieldCapturePolicy();
    now.mockReturnValue(2_000_000 + FIELD_POLICY_TTL_MS + 1);
    await Promise.all([loadFieldCapturePolicy(), loadFieldCapturePolicy()]);
    expect(apiGet).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it('a thrown fetch resolves null (never rejects)', async () => {
    apiGet.mockRejectedValueOnce(new Error('network'));
    expect(await loadFieldCapturePolicy()).toBeNull();
  });
});

describe('useFieldAcceptAccuracyM', () => {
  it('is null (no instant accept) while loading, then min(50, cap)', async () => {
    let resolve!: (v: unknown) => void;
    apiGet.mockReturnValue(new Promise((r) => (resolve = r)));
    const { result } = renderHook(() => useFieldAcceptAccuracyM());
    expect(result.current).toBeNull();
    resolve({ success: true, data: { geoFenceEnabled: true, maxAccuracyMeters: 35 } });
    await waitFor(() => expect(result.current).toBe(35));
  });

  it('stays null on fetch failure', async () => {
    apiGet.mockResolvedValue({ success: false, error: 'forbidden', status: 403 });
    const { result } = renderHook(() => useFieldAcceptAccuracyM());
    await waitFor(() => expect(apiGet).toHaveBeenCalled());
    await Promise.resolve();
    expect(result.current).toBeNull();
  });
});
