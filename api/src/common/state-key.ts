/**
 * State matching for element rates + costs (owner decision D5, 2026-12-05 — "ignore case + spaces").
 *
 * A rate is keyed per VENDOR × STATE × ELEMENT TYPE, and an installed element finds its rate through
 * its outlet's `Site.state`. Both sides go through THIS one function so "Maharashtra", " maharashtra ",
 * "MAHARASHTRA" share one key, as do "Tamil  Nadu" and "tamil nadu":
 *
 *   key = lower(trim(collapse-inner-whitespace(strip-zero-width(state))))
 *
 * A blank / whitespace-only / null state has NO key (returns ''), which callers treat as "No state on
 * outlet" (held) — never as a wildcard.
 */
/** Invisible characters a copy-paste can smuggle into a state (zero-width space/joiners, LRM/RLM marks, soft hyphen, word joiner, BOM). */
const ZERO_WIDTH = /[\u200B-\u200F\u00AD\u2060\uFEFF]/g;

export function stateKey(state: string | null | undefined): string {
  return stateLabel(state).toLowerCase();
}

/** The display label stored with a rate (zero-width chars removed, trimmed, inner spaces collapsed; casing as entered). */
export function stateLabel(state: string | null | undefined): string {
  if (typeof state !== 'string') return '';
  return state.replace(ZERO_WIDTH, '').replace(/\s+/g, ' ').trim();
}
