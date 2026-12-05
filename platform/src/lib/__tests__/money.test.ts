import { describe, it, expect } from 'vitest';
import {
  formatPaise,
  groupIndian,
  parseRupeeAmount,
  paiseToRupeeInput,
  sumPaise,
  toPaiseBigInt,
  formatQty,
} from '@/lib/money';

describe('groupIndian', () => {
  it('groups lakhs/crores the Indian way', () => {
    expect(groupIndian('5')).toBe('5');
    expect(groupIndian('999')).toBe('999');
    expect(groupIndian('1000')).toBe('1,000');
    expect(groupIndian('123456')).toBe('1,23,456');
    expect(groupIndian('123456789')).toBe('12,34,56,789');
  });
});

describe('formatPaise', () => {
  it('formats integer paise (string, number, bigint) with ₹ + Indian grouping + 2 dp', () => {
    expect(formatPaise('12345600')).toBe('₹1,23,456.00');
    expect(formatPaise(12345678)).toBe('₹1,23,456.78');
    expect(formatPaise(BigInt(5))).toBe('₹0.05');
    expect(formatPaise('0')).toBe('₹0.00');
    expect(formatPaise('-150')).toBe('-₹1.50');
  });

  it('is exact beyond Number.MAX_SAFE_INTEGER (BigInt string)', () => {
    expect(formatPaise('900719925474099312')).toBe('₹9,00,71,99,25,47,40,993.12');
  });

  it('never shows a missing / invalid amount as ₹0.00', () => {
    expect(formatPaise(null)).toBe('—');
    expect(formatPaise(undefined)).toBe('—');
    expect(formatPaise('12.5')).toBe('—');
    expect(formatPaise(1.5)).toBe('—');
    expect(formatPaise(null, 'Not set')).toBe('Not set');
  });
});

describe('parseRupeeAmount', () => {
  it('converts on the digits (no float error)', () => {
    expect(parseRupeeAmount('0.29')).toEqual({ ok: true, paise: '29', rupees: '0.29' });
    expect(parseRupeeAmount('1250.5')).toEqual({ ok: true, paise: '125050', rupees: '1250.50' });
    expect(parseRupeeAmount('₹1,250')).toEqual({ ok: true, paise: '125000', rupees: '1250.00' });
    expect(parseRupeeAmount(' 45 ')).toMatchObject({ ok: true, paise: '4500' });
  });

  it('rejects zero, negatives, >2 dp, junk and blanks', () => {
    expect(parseRupeeAmount('0')).toMatchObject({ ok: false, error: expect.stringMatching(/more than ₹0/) });
    expect(parseRupeeAmount('0.00')).toMatchObject({ ok: false });
    expect(parseRupeeAmount('-5')).toMatchObject({ ok: false });
    expect(parseRupeeAmount('1.234')).toMatchObject({ ok: false, error: expect.stringMatching(/2 decimal/) });
    expect(parseRupeeAmount('abc')).toMatchObject({ ok: false });
    expect(parseRupeeAmount('')).toMatchObject({ ok: false, error: 'Enter an amount.' });
    expect(parseRupeeAmount('123456789')).toMatchObject({ ok: false, error: expect.stringMatching(/too large/) });
  });
});

describe('paise helpers', () => {
  it('paiseToRupeeInput round-trips with parseRupeeAmount', () => {
    expect(paiseToRupeeInput('125050')).toBe('1250.50');
    expect(paiseToRupeeInput(null)).toBe('');
    const back = parseRupeeAmount(paiseToRupeeInput('7'));
    expect(back).toMatchObject({ ok: true, paise: '7' });
  });

  it('sumPaise is exact and skips invalid values', () => {
    expect(sumPaise(['10', 20, null, 'x', BigInt(5)])).toBe(BigInt(35));
  });

  it('toPaiseBigInt rejects non-integers', () => {
    expect(toPaiseBigInt('1e3')).toBeNull();
    expect(toPaiseBigInt(' 42 ')).toBe(BigInt(42));
  });

  it('formatQty shows 2 dp with Indian grouping', () => {
    expect(formatQty('1234.5')).toBe('1,234.50');
    expect(formatQty(3)).toBe('3.00');
    expect(formatQty(null)).toBe('—');
  });
});
