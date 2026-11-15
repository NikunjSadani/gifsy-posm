/**
 * Pure helper for the Nearby-map category filter (All / Recce to do / Install).
 *
 * The Nearby map loads ONE server-side nearby query (`fetchNearbySites`) — the outlets inside the
 * chosen radius, nearest first — and every row carries the work flags the tabs need, computed by the
 * API with the SAME rules the other field screens use:
 *  - `recceToDo`      — the `GET /sites?pendingRecce=true` rule /field/sites lists (no recce yet, or an
 *                       APP recce rejected; not closed by an ASM rejection);
 *  - `readyToInstall` — the rep's own recce here is in /field/work's READY_TO_INSTALL group (ASM + HO
 *                       approved, not installed yet).
 * So switching tabs is a client-side filter over that one payload — no extra requests. The map is
 * NOT gated by the per-device RS/Beat filter, so its counts differ from those beat-scoped screens.
 */

import type { NearbySite } from './sites';

/** The three map filters: everything, only recce-to-do, only ready-to-install. */
export type NearbyFilter = 'all' | 'recce' | 'install';

/** The subset of nearby `sites` to show for the active filter. Pure — unit-tested; never mutates. */
export function filterNearbySites(sites: NearbySite[], filter: NearbyFilter): NearbySite[] {
  switch (filter) {
    case 'recce':
      return sites.filter((s) => s.recceToDo === true);
    case 'install':
      return sites.filter((s) => s.readyToInstall === true);
    default:
      return sites;
  }
}
