/* ─── Money helpers (paise integers ↔ ₹ display) ────────────────────────────────
   Money travels as INTEGER PAISE (the API stores BigInt paise and serialises it as a string or a
   safe integer). Every helper here works on the integer digits with BigInt — there is NO float maths
   on money anywhere in the UI. Pure, no React, unit-tested.
─────────────────────────────────────────────────────────────────────────────── */

/** A paise amount as it arrives over JSON: a BigInt-as-string ("12345") or a safe integer. */
export type Paise = string | number | bigint;

/** Parse a paise value to a BigInt; null for a missing / non-integer value (never guesses). */
export function toPaiseBigInt(p: Paise | null | undefined): bigint | null {
  if (p == null) return null;
  if (typeof p === 'bigint') return p;
  if (typeof p === 'number') {
    return Number.isSafeInteger(p) ? BigInt(p) : null;
  }
  const s = p.trim();
  if (!/^-?\d+$/.test(s)) return null;
  return BigInt(s);
}

/** Indian digit grouping of a non-negative integer string: "123456789" → "12,34,56,789". */
export function groupIndian(digits: string): string {
  if (digits.length <= 3) return digits;
  const last3 = digits.slice(-3);
  let rest = digits.slice(0, -3);
  const parts: string[] = [];
  while (rest.length > 2) {
    parts.unshift(rest.slice(-2));
    rest = rest.slice(0, -2);
  }
  if (rest) parts.unshift(rest);
  return `${parts.join(',')},${last3}`;
}

/**
 * Format paise as Indian rupees: 12345678 → "₹1,23,456.78". A missing / invalid value renders the
 * `fallback` (default "—") — never "₹0.00", so an absent amount is never mistaken for zero.
 */
export function formatPaise(p: Paise | null | undefined, fallback = '—'): string {
  const v = toPaiseBigInt(p);
  if (v === null) return fallback;
  const neg = v < BigInt(0);
  const abs = neg ? -v : v;
  const rupees = (abs / BigInt(100)).toString();
  const paise = (abs % BigInt(100)).toString().padStart(2, '0');
  return `${neg ? '-' : ''}₹${groupIndian(rupees)}.${paise}`;
}

/** Paise → a plain editable rupee string ("1234.50"), or '' when absent. */
export function paiseToRupeeInput(p: Paise | null | undefined): string {
  const v = toPaiseBigInt(p);
  if (v === null || v < BigInt(0)) return '';
  return `${(v / BigInt(100)).toString()}.${(v % BigInt(100)).toString().padStart(2, '0')}`;
}

/** Sum paise values exactly (BigInt); invalid / missing entries are skipped. Returns a BigInt. */
export function sumPaise(values: Array<Paise | null | undefined>): bigint {
  let total = BigInt(0);
  for (const v of values) {
    const b = toPaiseBigInt(v);
    if (b !== null) total += b;
  }
  return total;
}

/** Largest rate the API accepts: ₹10,00,000 (mirrors api `MAX_RATE_RUPEES` in common/money.ts). */
export const MAX_RATE_PAISE = BigInt(100_000_000);

export type RupeeParse =
  | { ok: true; /** Integer paise as a string (exact). */ paise: string; /** Canonical "123.45". */ rupees: string }
  | { ok: false; error: string };

/**
 * Validate a typed rupee amount (a rate): a positive number with at most 2 decimal places. Commas
 * and a leading ₹ are tolerated ("₹1,250.5" → 125050 paise). Converted on the DIGITS — no float.
 */
export function parseRupeeAmount(input: string): RupeeParse {
  const raw = (input ?? '').trim().replace(/^₹\s*/, '').replace(/,/g, '');
  if (!raw) return { ok: false, error: 'Enter an amount.' };
  const m = /^(\d+)(?:\.(\d*))?$/.exec(raw);
  if (!m) return { ok: false, error: 'Enter a number, e.g. 125 or 125.50.' };
  const intPart = m[1].replace(/^0+(?=\d)/, '');
  const frac = m[2] ?? '';
  if (frac.length > 2) return { ok: false, error: 'Use at most 2 decimal places (paise).' };
  const paise = BigInt(intPart) * BigInt(100) + BigInt(frac.padEnd(2, '0') || '0');
  if (paise <= BigInt(0)) return { ok: false, error: 'The amount must be more than ₹0.' };
  if (paise > MAX_RATE_PAISE) return { ok: false, error: 'That amount is too large (max ₹10,00,000).' };
  const rupees = `${intPart}.${frac.padEnd(2, '0')}`;
  return { ok: true, paise: paise.toString(), rupees };
}

/** A quantity (Decimal over JSON — string or number) for display, 2 dp, Indian grouping. */
export function formatQty(q: string | number | null | undefined): string {
  if (q == null || q === '') return '—';
  const s = typeof q === 'number' ? (Number.isFinite(q) ? q.toFixed(2) : '') : q.trim();
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return String(q);
  const frac = (m[3] ?? '').padEnd(2, '0').slice(0, 2);
  return `${m[1]}${groupIndian(m[2])}.${frac}`;
}
