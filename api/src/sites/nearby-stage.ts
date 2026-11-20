import { recceFunnelStage } from '../common/drilldown-record';

/**
 * The field Nearby map's per-OUTLET execution stage (All tab pin colour). Four buckets only:
 *  - RECCE_PENDING        — no recce yet, or every recce is REJECTED (an HO-rejected APP recce awaiting
 *                           re-capture, an ASM-final-rejected APP recce — a MANUAL recce is still
 *                           possible — or an HO-rejected MANUAL recce);
 *  - IN_REVIEW            — a recce awaits ASM (APP SUBMITTED) or Head Office (APP ASM-approved, or a
 *                           MANUAL / re-captured recce SUBMITTED with hoReviewStatus PENDING);
 *  - INSTALLATION_PENDING — a recce is ASM- AND HO-approved (status APPROVED && hoReviewStatus APPROVED
 *                           — exactly the installation service's gate) with no installation yet;
 *  - INSTALLED            — an installation exists on one of the outlet's recces. ANY installation counts,
 *                           whatever its audit state — an audit-REJECTED (or rejection-upheld) install is
 *                           still physically installed and is the auditor's follow-up, not new field work.
 *
 * An outlet with several recces (unlimited MANUAL recces) is folded OUTSTANDING WORK FIRST
 * ({@link NEARBY_STAGE_PRECEDENCE}): ANY recce Installation pending → Installation pending; else ANY in
 * review → In review; else ANY installation → Installed; else Recce pending. So an installed outlet with a
 * newer ASM + HO-approved, not-yet-installed manual recce reads Installation pending — consistent with the
 * "Start installation" action its pin offers — and an old rejected recce never overrides real progress.
 */
export type NearbyStage = 'RECCE_PENDING' | 'IN_REVIEW' | 'INSTALLATION_PENDING' | 'INSTALLED';

/** Precedence for the multi-recce fold (outstanding work first): higher wins. */
export const NEARBY_STAGE_PRECEDENCE: Record<NearbyStage, number> = {
  RECCE_PENDING: 0,
  INSTALLED: 1,
  IN_REVIEW: 2,
  INSTALLATION_PENDING: 3,
};

/** The recce fields the fold reads (the nearby work-flag select already carries them). */
export interface NearbyStageRecce {
  status: string;
  hoReviewStatus: string;
  installation?: unknown | null;
}

/**
 * One recce's bucket — reuses {@link recceFunnelStage} (the drill-down / geo-map recce ladder) and
 * collapses it to the four field buckets. Every installation hangs off a recce (Installation.recceId
 * is required + unique), so `installation` present ⇒ INSTALLED.
 */
export function recceNearbyStage(r: NearbyStageRecce): NearbyStage {
  if (r.installation) return 'INSTALLED';
  switch (recceFunnelStage(r.status, r.hoReviewStatus)) {
    case 'NOT_STARTED':
    case 'RECCE_REJECTED':
      return 'RECCE_PENDING';
    case 'HO_APPROVED':
      // recceFunnelStage reads hoReviewStatus APPROVED as HO-approved even on a non-APPROVED status;
      // installation needs BOTH (installation.service gate), so only that pair is "ready to install".
      return r.status === 'APPROVED' ? 'INSTALLATION_PENDING' : 'IN_REVIEW';
    default:
      // RECCE_SUBMITTED (awaiting ASM), HO_REVIEW_PENDING (manual / re-capture awaiting HO),
      // ASM_APPROVED (awaiting HO).
      return 'IN_REVIEW';
  }
}

/**
 * The outlet's stage over ALL its (scoped) recces, outstanding work first: Installation pending >
 * In review > Installed > Recce pending; none → RECCE_PENDING.
 */
export function siteNearbyStage(recces: NearbyStageRecce[]): NearbyStage {
  let best: NearbyStage = 'RECCE_PENDING';
  for (const r of recces) {
    const st = recceNearbyStage(r);
    if (NEARBY_STAGE_PRECEDENCE[st] > NEARBY_STAGE_PRECEDENCE[best]) best = st;
  }
  return best;
}
