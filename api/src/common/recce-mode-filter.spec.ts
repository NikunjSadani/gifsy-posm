import { Prisma } from '@prisma/client';
import { RecceModeFilter, withRecceMode, withInstallRecceMode } from './recce-mode-filter';

/**
 * Partition proof for the funnel All / App / Manual toggle: `recceMode` is NON-NULL in the schema
 * (`RecceMode @default(APP)`), so for every funnel stage the APP-narrowed set and the MANUAL-narrowed
 * set are DISJOINT and their union is EXACTLY the ALL set (App + Manual = All, row by row). Evaluated
 * against an in-memory dataset covering every status × HO-status × mode × install combination.
 */
function match(row: any, where: any): boolean {
  for (const [k, v] of Object.entries(where ?? {})) {
    if (v === undefined) continue;
    if (k === 'AND') { if (!(Array.isArray(v) ? v : [v]).every((w) => match(row, w))) return false; continue; }
    const val = row?.[k];
    if (v === null) { if (val != null) return false; continue; }
    if (typeof v === 'object') {
      const o = v as Record<string, any>;
      if ('not' in o) { if (o.not === null ? val == null : val === o.not) return false; continue; }
      if (val == null || !match(val, o)) return false; // to-one relation filter
      continue;
    }
    if (val !== v) return false;
  }
  return true;
}

const recces: any[] = [];
const installs: any[] = [];
let n = 0;
for (const recceMode of ['APP', 'MANUAL']) {
  for (const status of ['SUBMITTED', 'APPROVED', 'REJECTED']) {
    for (const hoReviewStatus of ['NONE', 'PENDING', 'APPROVED', 'REJECTED']) {
      for (const approvedById of [null, 'asm-1']) {
        for (const installed of [null, 'SUBMITTED', 'AUDIT_APPROVED']) {
          for (const vendorId of ['v1', 'v2']) {
            const id = `r${n++}`;
            const site = { vendorId };
            const installation = installed
              ? { id: `i${id}`, recceId: id, clientId: 'c1', status: installed, site, recce: { recceMode } }
              : null;
            recces.push({ id, clientId: 'c1', recceMode, status, hoReviewStatus, approvedById, site, installation });
            if (installation) installs.push(installation);
          }
        }
      }
    }
  }
}

// A vendor-scoped base (as resolveScope builds it) — the toggle must partition WITHIN the scope.
const recceScope: Prisma.RecceWhereInput = { clientId: 'c1', site: { vendorId: 'v1' } };
const installScope: Prisma.InstallationWhereInput = { clientId: 'c1', site: { vendorId: 'v1' } };

const recceStages: Record<string, Prisma.RecceWhereInput> = {
  recced: { ...recceScope },
  asmApproved: { ...recceScope, status: 'APPROVED', approvedById: { not: null } },
  hoApproved: { ...recceScope, status: 'APPROVED', hoReviewStatus: 'APPROVED' },
  pendingInstall: { ...recceScope, status: 'APPROVED', hoReviewStatus: 'APPROVED', installation: null },
  pendingAsmReview: { ...recceScope, status: 'SUBMITTED', recceMode: 'APP', hoReviewStatus: 'NONE' },
  pendingHoReview: { ...recceScope, hoReviewStatus: 'PENDING' },
  rejected: { ...recceScope, status: 'REJECTED' },
};
const installStages: Record<string, Prisma.InstallationWhereInput> = {
  installed: { ...installScope },
  audited: { ...installScope, status: 'AUDIT_APPROVED' },
};

const ids = (rows: any[], where: any) => rows.filter((r) => match(r, where)).map((r) => r.id).sort();

describe('recce-mode-filter — APP ∪ MANUAL partitions ALL for every funnel stage', () => {
  it('the dataset has no null recceMode (schema: non-null, default APP)', () => {
    expect(recces.every((r) => r.recceMode === 'APP' || r.recceMode === 'MANUAL')).toBe(true);
  });

  for (const [stage, where] of Object.entries(recceStages)) {
    it(`recce stage "${stage}": APP and MANUAL are disjoint and their union equals ALL`, () => {
      const all = ids(recces, withRecceMode(where, RecceModeFilter.ALL));
      const app = ids(recces, withRecceMode(where, RecceModeFilter.APP));
      const manual = ids(recces, withRecceMode(where, RecceModeFilter.MANUAL));
      expect(app.filter((id) => manual.includes(id))).toEqual([]);
      expect([...app, ...manual].sort()).toEqual(all);
      expect(withRecceMode(where, RecceModeFilter.ALL)).toBe(where); // ALL = the same where, unchanged
      // Never widens the scope: every row is still in the vendor-v1 fleet.
      expect(recces.filter((r) => [...app, ...manual].includes(r.id)).every((r) => r.site.vendorId === 'v1')).toBe(true);
    });
  }

  for (const [stage, where] of Object.entries(installStages)) {
    it(`install stage "${stage}": APP and MANUAL (by recce.recceMode) are disjoint and their union equals ALL`, () => {
      const all = ids(installs, withInstallRecceMode(where, RecceModeFilter.ALL));
      const app = ids(installs, withInstallRecceMode(where, RecceModeFilter.APP));
      const manual = ids(installs, withInstallRecceMode(where, RecceModeFilter.MANUAL));
      expect(app.filter((id) => manual.includes(id))).toEqual([]);
      expect([...app, ...manual].sort()).toEqual(all);
      expect(all.length).toBeGreaterThan(0);
    });
  }
});
