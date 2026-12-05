import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { paymentsApi, confirmDescription, reportXlsxUrl, heldReasonLabel, fallbackNote, previewProblems, type PaymentPreview } from '@/lib/payments/api';
import { ratesApi, fetchVendorOptions, vendorOptionLabel, unitForMeasurement, unitLabel } from '@/lib/element-rates/api';

const fetchMock = vi.fn();
/** A previewed set (what generate must send back verbatim — owner D-A). */
const PV = (over: Partial<PaymentPreview> = {}): PaymentPreview => ({
  fingerprint: 'fp1', vendorIds: ['v1'], installPosmIds: ['ip1', 'ip2', 'ip3'], previewToken: 'tok', previewExpiresAt: null,
  lineCount: 3, totalPaise: 123456, vendors: [], lines: [], held: [], ...over,
});
const ok = (data: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify({ success: true, data }), { status }));
const fail = (status: number, error = 'nope') =>
  Promise.resolve(new Response(JSON.stringify({ success: false, error }), { status }));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('payments api', () => {
  it('generate posts EXACTLY the preview (scope, ids, token, fingerprint, total, count) and unwraps { report }', async () => {
    fetchMock.mockImplementation(() => ok({ report: { id: 'r1', code: 'PR-0001' } }));
    const res = await paymentsApi.generate(PV());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/payments/reports');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      vendorIds: ['v1'], installPosmIds: ['ip1', 'ip2', 'ip3'], previewToken: 'tok', fingerprint: 'fp1',
      confirmTotalPaise: 123456, confirmLineCount: 3,
    });
    expect(res).toMatchObject({ success: true, data: { code: 'PR-0001' } });
  });

  it('surfaces the 409 status + the problem list so the screen can name the elements and re-preview', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({
        success: false, error: '1 previewed element(s) can no longer be paid',
        data: { lineCount: 2, totalPaise: 1, problems: [{ installPosmId: 'ip1', outletCode: 'K1', elementCode: 'GSB', reason: 'Already paid in PR-0001.' }], problemCount: 1 },
      }), { status: 409 })),
    );
    const res = await paymentsApi.generate(PV());
    expect(res).toMatchObject({ success: false, status: 409 });
    expect(!res.success && previewProblems(res.details)).toEqual({
      problems: [{ installPosmId: 'ip1', outletCode: 'K1', elementCode: 'GSB', reason: 'Already paid in PR-0001.' }], count: 1,
    });
    expect(previewProblems(undefined)).toEqual({ problems: [], count: 0 });
  });

  it('preview posts an empty vendorIds list for "all vendors" and flattens vendors[].elements[] into lines', async () => {
    fetchMock.mockImplementation(() =>
      ok({
        fingerprint: 'fp-xyz', vendorIds: [], installPosmIds: ['a', 'b', 'c'], previewToken: 'tok', previewExpiresAt: '2026-12-05T10:30:00.000Z',
        lineCount: 3, totalPaise: 1500, heldCount: 1, notPayableCount: 2,
        held: [{ reason: 'RATE_MISSING', reasonLabel: 'Rate missing' }],
        vendors: [{ vendorId: 'v1', vendorCode: 'A', vendorName: 'Acme', lineCount: 3, totalPaise: 1500, fallbackLineCount: 1, elements: [
          { posmTypeId: 'p1', elementCode: 'G', elementName: 'Glow', unit: 'SQFT', lineCount: 2, qty: 10.5, totalPaise: 1000 },
          { posmTypeId: 'p2', elementCode: 'D', elementName: 'Dangler', unit: 'PIECE', lineCount: 1, qty: 1, totalPaise: 500 },
        ] }],
      }),
    );
    const res = await paymentsApi.preview([]);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/payments/preview');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ vendorIds: [] });
    expect(res.success && res.data.lines).toEqual([
      { vendorId: 'v1', vendorName: 'Acme', vendorCode: 'A', posmTypeId: 'p1', elementName: 'Glow', unit: 'SQFT', count: 2, qty: 10.5, amountPaise: 1000 },
      { vendorId: 'v1', vendorName: 'Acme', vendorCode: 'A', posmTypeId: 'p2', elementName: 'Dangler', unit: 'PIECE', count: 1, qty: 1, amountPaise: 500 },
    ]);
    expect(res.success && res.data).toMatchObject({ lineCount: 3, heldCount: 1, notPayableCount: 2 });
    expect(res.success && res.data.fingerprint).toBe('fp-xyz');
    expect(res.success && res.data).toMatchObject({ vendorIds: [], installPosmIds: ['a', 'b', 'c'], previewToken: 'tok' });
    expect(res.success && res.data.vendors[0]).toMatchObject({ vendorId: 'v1', fallbackLineCount: 1 });
    expect(fallbackNote(1)).toBe("1 element paid to the outlet's vendor (installer has no vendor)");
  });

  it('summary maps *AmountPaise → unpaid/paidPaise; history unwraps { reports }; xlsx url', async () => {
    fetchMock.mockImplementation(() =>
      ok({ rows: [{ vendorId: null, vendorCode: null, vendorName: 'No vendor', posmTypeId: 'p', elementCode: 'E', elementName: 'El', unit: 'SQFT',
        unpaidCount: 1, unpaidQty: 2, unpaidAmountPaise: 300, paidCount: 0, paidQty: 0, paidAmountPaise: 0,
        held: { NO_STATE: 1 }, heldCount: 1, notPayableCount: 0 }] }),
    );
    const s = await paymentsApi.summary('v 1');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/payments/summary?vendorId=v%201');
    expect(s.success && s.data.rows[0]).toMatchObject({ vendorId: null, unpaidPaise: 300, paidPaise: 0, held: { NO_STATE: 1 } });
    fetchMock.mockImplementation(() => ok({ reports: [{ id: 'r', code: 'PR-0001' }] }));
    const h = await paymentsApi.history();
    expect(fetchMock.mock.calls[1][0]).toBe('/api/payments/reports');
    expect(h).toMatchObject({ success: true, data: [{ code: 'PR-0001' }] });
    expect(reportXlsxUrl('abc')).toBe('/api/payments/reports/abc.xlsx');
  });

  it('confirmDescription states the count, the ₹ total, irreversibility and held items', () => {
    expect(confirmDescription({ lineCount: 3, totalPaise: '12345600' }, 2)).toBe(
      'This marks exactly the 3 previewed elements as paid for ₹1,23,456.00 to all vendors. This cannot be undone. Anything approved after this preview goes into the next report. 2 held elements are not included.',
    );
    expect(confirmDescription({ lineCount: 1, totalPaise: 100 }, 0, ['Acme', 'Beta'])).toBe(
      'This marks exactly the 1 previewed element as paid for ₹1.00 to Acme, Beta. This cannot be undone. Anything approved after this preview goes into the next report.',
    );
  });

  it('generate refuses to send without a full preview (fingerprint / token / ids) — no request made', async () => {
    expect(await paymentsApi.generate(PV({ previewToken: '' }))).toMatchObject({ success: false, status: 400 });
    expect(await paymentsApi.generate(PV({ installPosmIds: [] }))).toMatchObject({ success: false, status: 400 });
    const res = await paymentsApi.generate(PV({ fingerprint: '' }));
    expect(res).toMatchObject({ success: false, status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('held reasons have plain labels (unknown passes through)', () => {
    expect(heldReasonLabel('RATE_MISSING')).toBe('Rate missing');
    expect(heldReasonLabel('NO_STATE')).toBe('No state on outlet');
    expect(heldReasonLabel('SIZE_MISSING')).toBe('Size missing');
    expect(heldReasonLabel('AMOUNT_ZERO')).toBe('Amount rounds to ₹0');
    expect(heldReasonLabel('OTHER')).toBe('OTHER');
  });
});

describe('element-rates api', () => {
  it('list builds the filter query and unwraps { rates }', async () => {
    fetchMock.mockImplementation(() => ok({ rates: [{ id: 'r1' }] }));
    const res = await ratesApi.list({ vendorId: 'v1', state: ' Goa ', status: 'DRAFT' });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/element-rates?vendorId=v1&state=Goa&status=DRAFT');
    expect(res).toMatchObject({ success: true, data: [{ id: 'r1' }] });
  });

  it('upsert PUTs {vendorId, state, posmTypeId, amount}', async () => {
    fetchMock.mockImplementation(() => ok({ rate: { id: 'r1' }, warning: null }));
    await ratesApi.upsert({ vendorId: 'v', state: 'Goa', posmTypeId: 'p', amount: 12.5 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/element-rates');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ vendorId: 'v', state: 'Goa', posmTypeId: 'p', amount: 12.5 });
  });

  it('transitions hit the controller routes; single ones unwrap { rate }, bulk ones { succeeded, failed }', async () => {
    fetchMock.mockImplementation(() => ok({ rate: { id: 'a' }, succeeded: [], failed: [], events: [{ id: 'e1' }, { id: 'e2' }] }));
    const sub = await ratesApi.submit('a');
    await ratesApi.submitMany(['a', 'b']);
    await ratesApi.approve('a', 4550);
    const many = await ratesApi.approveMany([{ id: 'a', expectedDraftPaise: 100 }, { id: 'b', expectedDraftPaise: 200 }]);
    await ratesApi.sendBack('a', 'wrong');
    await ratesApi.unlock('a', 'change');
    const hist = await ratesApi.history('a');
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      '/api/element-rates/a/submit',
      '/api/element-rates/submit',
      '/api/element-rates/a/approve',
      '/api/element-rates/approve',
      '/api/element-rates/a/send-back',
      '/api/element-rates/a/unlock',
      '/api/element-rates/a/history',
    ]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ ids: ['a', 'b'] });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({ expectedDraftPaise: 4550 });
    expect(JSON.parse(fetchMock.mock.calls[3][1].body)).toEqual({
      items: [{ id: 'a', expectedDraftPaise: 100 }, { id: 'b', expectedDraftPaise: 200 }],
    });
    expect(JSON.parse(fetchMock.mock.calls[4][1].body)).toEqual({ reason: 'wrong' });
    expect(sub).toMatchObject({ success: true, data: { id: 'a' } });
    expect(many).toMatchObject({ success: true, data: { succeeded: [], failed: [] } });
    // The API returns history oldest-first; the client shows newest first.
    expect(hist).toMatchObject({ success: true, data: [{ id: 'e2' }, { id: 'e1' }] });
  });

  it('vendor options come from GET /api/element-rates/vendors ({ vendors }); errors pass through', async () => {
    fetchMock.mockImplementationOnce(() =>
      ok({ vendors: [{ id: 'v1', code: 'A', name: 'A', isActive: true }, { id: 'v2', code: 'B', name: 'B', isActive: false }] }),
    );
    const res = await fetchVendorOptions();
    expect(res).toMatchObject({ success: true, data: [{ id: 'v1' }, { id: 'v2', isActive: false }] });
    expect(res.success && res.data.map(vendorOptionLabel)).toEqual(['A (A)', 'B (B) (inactive)']);
    fetchMock.mockImplementationOnce(() => fail(403));
    expect(await fetchVendorOptions()).toMatchObject({ success: false, status: 403 });
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/element-rates/vendors', '/api/element-rates/vendors']);
  });

  it('unit follows the element measurement', () => {
    expect(unitForMeasurement('UNIT')).toBe('PIECE');
    expect(unitForMeasurement('DIMENSION')).toBe('SQFT');
    expect(unitLabel('SQFT')).toBe('per sq ft');
    expect(unitLabel('PIECE')).toBe('per piece');
  });
});
