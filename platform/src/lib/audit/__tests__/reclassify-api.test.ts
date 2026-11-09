import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the network edge so we can assert the exact path + body the reclassify helpers build.
const { post, get } = vi.hoisted(() => ({
  post: vi.fn<(path: string, body?: unknown) => Promise<unknown>>(() =>
    Promise.resolve({ success: true, data: {} }),
  ),
  get: vi.fn<(url: string) => Promise<unknown>>(() => Promise.resolve({ success: true, data: [] })),
}));
vi.mock('@/lib/api-client', () => ({ api: { post, get } }));

import {
  reclassifyInstallation,
  fetchElementTypes,
  type ElementTypeOption,
} from '@/lib/audit/api';

beforeEach(() => {
  post.mockClear();
  get.mockClear();
});

describe('reclassifyInstallation', () => {
  it('POSTs the per-slot changes to the audit reclassify endpoint (id encoded)', async () => {
    await reclassifyInstallation('inst 1/x', { changes: [{ slotNo: 1, posmTypeId: 'pt-9' }] });
    expect(post).toHaveBeenCalledWith('/api/audit/installations/inst%201%2Fx/reclassify', {
      changes: [{ slotNo: 1, posmTypeId: 'pt-9' }],
    });
  });
});

describe('fetchElementTypes', () => {
  const t = (over: Partial<ElementTypeOption>): ElementTypeOption => ({
    id: 'id', code: 'C', name: 'N', isGsb: false, isActive: true, ...over,
  });

  it('reads /api/posm-types and filters out inactive types', async () => {
    get.mockResolvedValueOnce({
      success: true,
      data: [t({ id: 'a', isActive: true }), t({ id: 'b', isActive: false })],
    });
    const res = await fetchElementTypes();
    expect(get).toHaveBeenCalledWith('/api/posm-types');
    expect(res.success && res.data.map((x) => x.id)).toEqual(['a']);
  });

  it('passes a failed response straight through', async () => {
    get.mockResolvedValueOnce({ success: false, status: 403, error: 'nope' });
    const res = await fetchElementTypes();
    expect(res.success).toBe(false);
  });
});
