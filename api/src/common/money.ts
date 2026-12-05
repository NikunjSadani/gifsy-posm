/**
 * Money helpers for the element-cost / payment path. Money is ALWAYS integer paise (BigInt in the DB,
 * BigInt in calculations) — never a float. API responses carry paise as plain JSON numbers (`…Paise`
 * fields): every amount is bounded far below Number.MAX_SAFE_INTEGER (rates ≤ ₹10,00,000; a tenant's
 * total spend is many orders of magnitude below 9×10^13 rupees), and {@link paiseToNumber} refuses
 * anything that is not exactly representable rather than silently rounding.
 */

/** Highest rate the API accepts, in rupees (per sq ft or per piece) — a typo guard, not a business cap. */
export const MAX_RATE_RUPEES = 1_000_000;
export const MAX_RATE_PAISE = BigInt(MAX_RATE_RUPEES) * 100n;

/**
 * Parse a rupee amount into paise, STRICTLY: digits with at most 2 decimals, > 0, ≤ MAX_RATE_RUPEES.
 * Accepts a JS number (e.g. 12.5 from JSON / an Excel numeric cell) or a string; a string may carry a
 * leading "₹"/"Rs"/"INR", thousands separators (commas) and surrounding spaces. Returns `null` when the
 * value is not a valid amount — the caller turns that into a 400 / an upload row error.
 */
export function parseRupeesToPaise(input: unknown): bigint | null {
  let s: string;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    // A JS number like 12.5 / 0.1 + 0.2: round to 6 dp first so binary noise (12.499999999) can't
    // masquerade as a 3rd decimal, then require ≤ 2 real decimals below.
    s = String(Number(input.toFixed(6)));
    if (/e/i.test(s)) return null; // 1e21 / 1e-7 — never a sane rate
  } else if (typeof input === 'string') {
    s = input.trim().replace(/^(₹|rs\.?|inr)\s*/i, '').replace(/,/g, '').trim();
  } else {
    return null;
  }
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const paise = BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0');
  if (paise <= 0n || paise > MAX_RATE_PAISE) return null;
  return paise;
}

/** Paise → a JSON-safe number. Throws (never rounds) if the value isn't exactly representable. */
export function paiseToNumber(p: bigint): number {
  const n = Number(p);
  if (!Number.isSafeInteger(n)) throw new Error(`Amount out of range: ${p.toString()} paise`);
  return n;
}

/** Paise → rupees as a number with 2 decimals (for Excel numeric cells). */
export function paiseToRupees(p: bigint): number {
  return paiseToNumber(p) / 100;
}

/**
 * Paise → an Indian-format rupee label: 123456789n → "₹12,34,567.89"; 5n → "₹0.05"; negative values
 * get a leading "-" (never produced by this feature, kept total).
 */
export function formatRupees(p: bigint): string {
  const neg = p < 0n;
  const abs = neg ? -p : p;
  const rupees = (abs / 100n).toString();
  const paise = (abs % 100n).toString().padStart(2, '0');
  // Indian grouping: last 3 digits, then groups of 2.
  let grouped = rupees;
  if (rupees.length > 3) {
    const head = rupees.slice(0, -3);
    const tail = rupees.slice(-3);
    grouped = `${head.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${tail}`;
  }
  return `${neg ? '-' : ''}₹${grouped}.${paise}`;
}

/**
 * Amount for a quantity in HUNDREDTHS (qtyCenti: 12.34 sq ft = 1234) × a rate in paise, rounded
 * HALF-UP to whole paise: round(qtyCenti × ratePaise / 100). Both inputs are non-negative integers, so
 * BigInt floor division after adding 50 is exact half-up.
 */
export function amountPaiseFor(qtyCenti: number, ratePaise: bigint): bigint {
  if (!Number.isSafeInteger(qtyCenti) || qtyCenti < 0) throw new Error(`Invalid quantity: ${qtyCenti}`);
  if (ratePaise < 0n) throw new Error('Invalid rate');
  return (BigInt(qtyCenti) * ratePaise + 50n) / 100n;
}

/** qtyCenti → a 2-dp number (1234 → 12.34). */
export function centiToNumber(qtyCenti: number): number {
  return qtyCenti / 100;
}

/** qtyCenti → the exact "12.34" decimal string (for a Prisma Decimal column). */
export function centiToDecimalString(qtyCenti: number): string {
  const s = String(qtyCenti).padStart(3, '0');
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}
