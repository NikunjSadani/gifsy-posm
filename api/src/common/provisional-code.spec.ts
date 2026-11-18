import 'reflect-metadata'; // class-transformer's @Type needs it when the DTO is loaded standalone
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { displayOutletCode, reportOutletCode, isProvisionalCode, isReservedOutletCode, RESERVED_PREFIX_MESSAGE } from './provisional-code';
import { CreateManualRecceDto } from '../recce/dto/create-manual-recce.dto';

describe('reserved provisional prefix — case- and space-insensitive for USER input', () => {
  it.each(['MAN-x', 'man-x', ' Man-x ', '\tmAn-123'])('"%s" is reserved', (c) => {
    expect(isReservedOutletCode(c)).toBe(true);
  });

  it.each(['K1', 'MANX', 'MA N-1', 'X-MAN-1', '', undefined])('"%s" is not reserved', (c) => {
    expect(isReservedOutletCode(c as string)).toBe(false);
  });

  it('isProvisionalCode (classifies SYSTEM-minted stored codes) is unchanged: exact "MAN-" only', () => {
    expect(isProvisionalCode('MAN-abc')).toBe(true);
    expect(isProvisionalCode('man-abc')).toBe(false);
  });

  it('displayOutletCode: provisional → the human label (same text as the platform); real codes unchanged', () => {
    expect(displayOutletCode('MAN-abc')).toBe('Provisional — Outlet ID pending');
    expect(displayOutletCode('K1')).toBe('K1');
    expect(displayOutletCode(null)).toBe('');
  });

  it('reportOutletCode: label + short ref; inactive orphan says so; real codes unchanged', () => {
    expect(reportOutletCode('MAN-d966530a-d8ac', 'ACTIVE')).toBe('Provisional — Outlet ID pending · ref d966530a');
    expect(reportOutletCode('MAN-d966530a-d8ac', 'INACTIVE')).toBe('Provisional walk-in (inactive) · ref d966530a');
    expect(reportOutletCode('K1', 'INACTIVE')).toBe('K1');
    expect(reportOutletCode(null)).toBe('');
  });

  it('message names the prefix', () => {
    expect(RESERVED_PREFIX_MESSAGE).toBe('Outlet ID cannot start with the reserved prefix "MAN-".');
  });
});

describe('CreateManualRecceDto.outletId — reserved prefix refused in any case / padding', () => {
  const base = { outletName: 'Shop', posms: [] };
  it.each(['MAN-x', 'man-x', ' Man-x '])('refuses "%s"', async (outletId) => {
    const errs = await validate(plainToInstance(CreateManualRecceDto, { ...base, outletId }));
    expect(errs.map((e) => e.property)).toContain('outletId');
  });
  it('accepts a normal Outlet ID', async () => {
    const errs = await validate(plainToInstance(CreateManualRecceDto, { ...base, outletId: 'K1' }));
    expect(errs.map((e) => e.property)).not.toContain('outletId');
  });
});

describe('CreateManualRecceDto — optional Pincode + Beat Name (same limits as the Site DTOs)', () => {
  const base = { outletName: 'Shop', posms: [] };
  const props = async (extra: Record<string, unknown>) =>
    (await validate(plainToInstance(CreateManualRecceDto, { ...base, ...extra }))).map((e) => e.property);
  it('both optional', async () => {
    const p = await props({});
    expect(p).not.toContain('outletPincode');
    expect(p).not.toContain('outletBeatName');
  });
  it('pincode ≤ 20, beat name ≤ 120 accepted', async () => {
    const p = await props({ outletPincode: '5'.repeat(20), outletBeatName: 'b'.repeat(120) });
    expect(p).not.toContain('outletPincode');
    expect(p).not.toContain('outletBeatName');
  });
  it('pincode 21 / beat name 121 / non-strings rejected', async () => {
    expect(await props({ outletPincode: '5'.repeat(21), outletBeatName: 'b'.repeat(121) }))
      .toEqual(expect.arrayContaining(['outletPincode', 'outletBeatName']));
    expect(await props({ outletPincode: 560001, outletBeatName: 7 }))
      .toEqual(expect.arrayContaining(['outletPincode', 'outletBeatName']));
  });
});
