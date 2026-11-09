/**
 * Owner decision 2026-11-07: when HO REJECTS an auditor's element change (reclassify), the WHOLE
 * installation is rejected and TERMINAL — the same end state as HO upholding an audit rejection
 * (`status = AUDIT_REJECTED`, `hoReviewStatus = REJECTED`, HO's remarks in `hoRejectionReason`), plus
 * `reclassifyStatus = REJECTED`.
 *
 * This predicate tells that closure apart from an HO-upheld AUDIT rejection: an auditor's own reject
 * always carries a controlled `rejectionReasonCode`, whereas the element-change closure never writes
 * one (the auditor never settled the audit). So a legacy row — reclassify rejected under the old
 * "return to auditor" rule, then audit-rejected (with a code) and HO-upheld — is never mistaken for it.
 */
export function isReclassifyRejectedFinal(inst: {
  status: string;
  hoReviewStatus: string;
  reclassifyStatus: string;
  rejectionReasonCode: string | null;
}): boolean {
  return (
    inst.reclassifyStatus === 'REJECTED' &&
    inst.status === 'AUDIT_REJECTED' &&
    inst.hoReviewStatus === 'REJECTED' &&
    inst.rejectionReasonCode == null
  );
}
