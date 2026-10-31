/**
 * Pure helpers for the Nearby-map category filter (All / Recce to do / Install).
 *
 * The map plots every geotagged outlet; this module turns the TWO work sets — the "Recce to do"
 * outlet ids (from `fetchAllSites({ pendingRecce: true })`) and the "Ready to install" site ids
 * (from the rep's own recces via `groupRecces`) — into the subset of plotted sites to display.
 *
 * SAME CLASSIFICATION, DIFFERENT SCOPE: the recce-to-do ids are the backend's pendingRecce set (the
 * same "no recce OR rejected app recce" rule /field/sites uses) and the install ids are the same
 * READY_TO_INSTALL grouping /field/work renders — but the Nearby map is INTENTIONALLY fleet-wide
 * (not gated by the per-device RS/Beat filter), so its membership/counts will NOT equal those
 * beat-scoped screens'. Pure — unit-tested.
 */

import type { Site } from './sites';
import { groupRecces, type RecceListRow } from './recce-api';

/** The three map filters: everything, only recce-to-do, only ready-to-install. */
export type NearbyFilter = 'all' | 'recce' | 'install';

/**
 * The site ids that are READY TO INSTALL — the `site.id`s of the recces /field/work places in its
 * READY_TO_INSTALL group (HO-approved recce, not yet installed). Grouping the FULL recce list and
 * taking that one group is correct: the only other thing /field/work does before grouping is drop
 * APP-rejected recces, which classify to NEEDS_RECAPTURE and so never reach READY_TO_INSTALL anyway.
 */
export function readyToInstallSiteIds(recces: RecceListRow[]): Set<string> {
  // Defensive: drop any null/garbage row so a malformed payload can't throw inside classifyRecce
  // (which reads `r.status`) and blank the whole Install set.
  const clean = (recces ?? []).filter((r): r is RecceListRow => !!r && typeof r.status === 'string');
  const group = groupRecces(clean).find((g) => g.key === 'READY_TO_INSTALL');
  return new Set(group?.recces.map((r) => r.site.id) ?? []);
}

/**
 * The subset of plotted `sites` to show for the active filter, joining the work sets onto the
 * geotagged sites by id. "All" is every site (current behaviour); "recce"/"install" keep only the
 * sites whose id is in the matching set. A site in a work set but not among `sites` (e.g. not
 * geotagged) simply isn't shown — the same as today. Pure — unit-tested.
 */
export function filterNearbySites(
  sites: Site[],
  filter: NearbyFilter,
  recceToDoIds: ReadonlySet<string>,
  installIds: ReadonlySet<string>,
): Site[] {
  switch (filter) {
    case 'recce':
      return sites.filter((s) => recceToDoIds.has(s.id));
    case 'install':
      return sites.filter((s) => installIds.has(s.id));
    default:
      return sites;
  }
}
