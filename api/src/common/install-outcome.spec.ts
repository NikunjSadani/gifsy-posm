import {
  installApprovedAt,
  installAuditedSql,
  installAuditedWhere,
  installRejectedWhere,
  isInstallAudited,
  isInstallHoOverruled,
  isInstallRejected,
} from './install-outcome';
import { installFunnelStage, installLifecycleLabel } from './drilldown-record';

/** The owner's rule (2026-11-15), written out literally as a truth table (independent of the code). */
const TABLE: [status: string, ho: string, audited: boolean, rejected: boolean][] = [
  ['SUBMITTED', 'NONE', false, false],
  ['SUBMITTED', 'PENDING', false, false],
  ['AUDIT_APPROVED', 'NONE', true, false],
  ['AUDIT_APPROVED', 'APPROVED', true, false],
  ['AUDIT_REJECTED', 'NONE', false, true],
  ['AUDIT_REJECTED', 'PENDING', false, true], // awaiting HO → stays rejected (today's semantics)
  ['AUDIT_REJECTED', 'REJECTED', false, true], // HO upheld → rejected
  ['AUDIT_REJECTED', 'APPROVED', true, false], // HO overruled → audited, NOT rejected
];

describe('install-outcome — the ONE audited/rejected rule', () => {
  it.each(TABLE)('%s + HO %s → audited=%s rejected=%s', (status, hoReviewStatus, audited, rejected) => {
    expect(isInstallAudited({ status, hoReviewStatus })).toBe(audited);
    expect(isInstallRejected({ status, hoReviewStatus })).toBe(rejected);
    expect(isInstallHoOverruled({ status, hoReviewStatus })).toBe(status === 'AUDIT_REJECTED' && hoReviewStatus === 'APPROVED');
    // The drill-down badge uses the same rule.
    expect(installFunnelStage(status, hoReviewStatus) === 'AUDITED').toBe(audited);
    // …and every REJECTED install lands on a rejected rung (never "Audit pending" / INSTALLED).
    expect(
      ['INSTALL_REJECTED', 'INSTALL_AUDIT_REJECTED_HO_PENDING', 'INSTALL_AUDIT_REJECTED'].includes(
        installFunnelStage(status, hoReviewStatus),
      ),
    ).toBe(rejected);
  });

  it('Prisma + SQL forms spell the same rule', () => {
    // AND-wrapped: spreading into a scope where can never overwrite its OR / status (or be overwritten).
    expect(installAuditedWhere()).toEqual({
      AND: [{ OR: [{ status: 'AUDIT_APPROVED' }, { status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED' }] }],
    });
    expect(installRejectedWhere()).toEqual({ AND: [{ status: 'AUDIT_REJECTED', hoReviewStatus: { not: 'APPROVED' } }] });
    expect(installAuditedSql('i').sql).toBe(
      `(i."status" = 'AUDIT_APPROVED' OR (i."status" = 'AUDIT_REJECTED' AND i."hoReviewStatus" = 'APPROVED'))`,
    );
  });

  it('a scope that carries its own top-level OR survives the spread (no key clobbering)', () => {
    const scopeOr = [{ siteId: 's1' }, { siteId: 's2' }];
    const audited = { clientId: 'c1', OR: scopeOr, ...installAuditedWhere() };
    expect(audited.OR).toBe(scopeOr);
    const rejected = { clientId: 'c1', status: 'SUBMITTED' as const, ...installRejectedWhere() };
    expect(rejected.status).toBe('SUBMITTED'); // the scope's own key is kept; the rule ANDs alongside
  });

  it('turnaround end: auditedAt for an audit approval; hoReviewedAt for an HO overrule; null otherwise', () => {
    const a = new Date('2026-01-02'), h = new Date('2026-01-05');
    expect(installApprovedAt({ status: 'AUDIT_APPROVED', hoReviewStatus: 'NONE', auditedAt: a, hoReviewedAt: null })).toBe(a);
    expect(installApprovedAt({ status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED', auditedAt: a, hoReviewedAt: h })).toBe(h);
    expect(installApprovedAt({ status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED', auditedAt: a, hoReviewedAt: null })).toBe(a);
    expect(installApprovedAt({ status: 'AUDIT_REJECTED', hoReviewStatus: 'REJECTED', auditedAt: a, hoReviewedAt: h })).toBeNull();
  });

  it('readable label for an overrule', () => {
    expect(installLifecycleLabel('AUDIT_REJECTED', 'APPROVED')).toBe('Audit rejected → HO approved');
    expect(installLifecycleLabel('AUDIT_REJECTED', 'PENDING')).toBe('Audit rejected');
    expect(installLifecycleLabel('AUDIT_REJECTED')).toBe('Audit rejected');
    expect(installLifecycleLabel('AUDIT_APPROVED', 'NONE')).toBe('Audited');
  });
});
