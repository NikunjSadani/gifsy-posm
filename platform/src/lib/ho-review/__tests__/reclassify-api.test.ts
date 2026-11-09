import { describe, it, expect, vi, beforeEach } from 'vitest';

const { post, get } = vi.hoisted(() => ({
  post: vi.fn<(path: string, body?: unknown) => Promise<unknown>>(() =>
    Promise.resolve({ success: true, data: {} }),
  ),
  get: vi.fn<(url: string) => Promise<unknown>>(() => Promise.resolve({ success: true, data: {} })),
}));
vi.mock('@/lib/api-client', () => ({ api: { post, get } }));

import { approveReclassify, rejectReclassify, kindLabel, installOutcome } from '@/lib/ho-review/api';

beforeEach(() => {
  post.mockClear();
});

describe('approveReclassify', () => {
  it('POSTs to the reclassify/approve endpoint with an empty body (id encoded)', async () => {
    await approveReclassify('i 1');
    expect(post).toHaveBeenCalledWith('/api/ho-review/installations/i%201/reclassify/approve', {});
  });
});

describe('rejectReclassify', () => {
  it('POSTs to the reclassify/reject endpoint with the REQUIRED remarks (trimmed)', async () => {
    await rejectReclassify('i1', { reason: '  wrong element  ' });
    expect(post).toHaveBeenCalledWith('/api/ho-review/installations/i1/reclassify/reject', { reason: 'wrong element' });
  });
});

describe('installOutcome — HO-side terminal state label', () => {
  it('an HO-rejected element change reads as a final installation rejection', () => {
    expect(installOutcome({ reclassifyRejectedFinal: true, status: 'AUDIT_REJECTED', hoReviewStatus: 'REJECTED' })).toBe(
      'Installation rejected — element change declined by HO (final)',
    );
  });
  it('an HO-upheld audit rejection and an override read distinctly', () => {
    expect(installOutcome({ status: 'AUDIT_REJECTED', hoReviewStatus: 'REJECTED' })).toBe('Installation rejected — audit rejection upheld by HO (final)');
    expect(installOutcome({ status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED' })).toBe('Approved by HO (audit rejection overridden)');
    expect(installOutcome({ status: 'SUBMITTED', hoReviewStatus: 'NONE' })).toBeNull();
  });
});

describe('kindLabel', () => {
  it('labels the two HO review kinds distinctly', () => {
    expect(kindLabel('RECLASSIFY')).toBe('Element change');
    expect(kindLabel('AUDIT_REJECT')).toBe('Audit rejection');
  });
});

describe('isFinalInstallRejection', () => {
  it('true for an HO-declined element change or an upheld audit rejection; false otherwise', async () => {
    const { isFinalInstallRejection } = await import('@/lib/ho-review/api');
    expect(isFinalInstallRejection({ status: 'AUDIT_REJECTED', reclassifyRejectedFinal: true })).toBe(true);
    expect(isFinalInstallRejection({ status: 'AUDIT_REJECTED', hoReviewStatus: 'REJECTED' })).toBe(true);
    expect(isFinalInstallRejection({ status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED' })).toBe(false);
    expect(isFinalInstallRejection({ status: 'AUDIT_APPROVED' })).toBe(false);
  });
});
