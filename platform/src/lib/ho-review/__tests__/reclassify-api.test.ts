import { describe, it, expect, vi, beforeEach } from 'vitest';

const { post, get } = vi.hoisted(() => ({
  post: vi.fn((_path: string, _body?: unknown) => Promise.resolve({ success: true, data: {} })),
  get: vi.fn((_url: string): Promise<unknown> => Promise.resolve({ success: true, data: {} })),
}));
vi.mock('@/lib/api-client', () => ({ api: { post, get } }));

import { approveReclassify, rejectReclassify, kindLabel } from '@/lib/ho-review/api';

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
  it('POSTs to the reclassify/reject endpoint with the optional note', async () => {
    await rejectReclassify('i1', { reason: 'not needed' });
    expect(post).toHaveBeenCalledWith('/api/ho-review/installations/i1/reclassify/reject', { reason: 'not needed' });
  });

  it('defaults to an empty body when no note is given', async () => {
    await rejectReclassify('i1');
    expect(post).toHaveBeenCalledWith('/api/ho-review/installations/i1/reclassify/reject', {});
  });
});

describe('kindLabel', () => {
  it('labels the two HO review kinds distinctly', () => {
    expect(kindLabel('RECLASSIFY')).toBe('Element change');
    expect(kindLabel('AUDIT_REJECT')).toBe('Audit rejection');
  });
});
