import { funnelStageToGeo, siteFunnelStage } from '../common/drilldown-record';
import {
  GEO_STAGES,
  geoPayload,
  geoSiteScopeSql,
  geoSql,
  geoStageIndex,
  INSTALL_RANK_SQL,
  RECCE_RANK_SQL,
} from './geo-stage';

/**
 * PARITY: the SQL-side rank table (mirrored by geoStageIndex) must equal the drill-down badge ladder —
 * `funnelStageToGeo(siteFunnelStage(recces, installs))` with the FULL install shape (status +
 * hoReviewStatus, i.e. `installFunnelStage`, the install badge; owner 2026-11-15: pin = badge) — for
 * EVERY combination of 0–2 recces × 0–2 installs over every enum value.
 */
const RECCE_STATUSES = ['SUBMITTED', 'APPROVED', 'REJECTED'];
const HO = ['NONE', 'PENDING', 'APPROVED', 'REJECTED'];
const INSTALL_STATUSES = ['SUBMITTED', 'AUDIT_APPROVED', 'AUDIT_REJECTED'];

const recceStates = RECCE_STATUSES.flatMap((status) => HO.map((hoReviewStatus) => ({ status, hoReviewStatus })));
const installStates = INSTALL_STATUSES.flatMap((status) => HO.map((hoReviewStatus) => ({ status, hoReviewStatus })));
const upTo2 = <T>(xs: T[]): T[][] => [[], ...xs.map((a) => [a]), ...xs.flatMap((a) => xs.map((b) => [a, b]))];

const expected = (
  recces: { status: string; hoReviewStatus: string }[],
  installs: { status: string; hoReviewStatus?: string }[],
) => GEO_STAGES.indexOf(funnelStageToGeo(siteFunnelStage(recces, installs)));

describe('geo-stage — SQL rank table ≡ siteFunnelStage → funnelStageToGeo', () => {
  it('stages vocabulary is the 6-value map order (matches FE STAGE_ORDER)', () => {
    expect(GEO_STAGES).toEqual(['NONE', 'RECCED', 'ASM_APPROVED', 'HO_APPROVED', 'INSTALLED', 'AUDITED']);
  });

  it('every combination of 0–2 recces × 0–2 installs agrees', () => {
    let n = 0;
    for (const recces of upTo2(recceStates)) {
      for (const installs of upTo2(installStates)) {
        const got = geoStageIndex(recces, installs);
        const want = expected(recces, installs);
        if (got !== want) throw new Error(`mismatch ${JSON.stringify({ recces, installs, got, want })}`);
        n++;
      }
    }
    expect(n).toBe(157 * 157); // (1+12+144) recce sets × (1+12+144) install sets
  });

  it.each([
    ['no recce, no install → NONE', [], [], 'NONE'],
    ['APP SUBMITTED in ASM stage → RECCED', [{ status: 'SUBMITTED', hoReviewStatus: 'NONE' }], [], 'RECCED'],
    ['MANUAL / re-capture at HO (SUBMITTED+PENDING) → RECCED, never ASM_APPROVED', [{ status: 'SUBMITTED', hoReviewStatus: 'PENDING' }], [], 'RECCED'],
    ['ASM-rejected (REJECTED+NONE) → RECCED', [{ status: 'REJECTED', hoReviewStatus: 'NONE' }], [], 'RECCED'],
    ['HO-rejected (REJECTED+REJECTED) → RECCED', [{ status: 'REJECTED', hoReviewStatus: 'REJECTED' }], [], 'RECCED'],
    ['ASM approved, HO pending → ASM_APPROVED', [{ status: 'APPROVED', hoReviewStatus: 'PENDING' }], [], 'ASM_APPROVED'],
    ['HO approved → HO_APPROVED', [{ status: 'APPROVED', hoReviewStatus: 'APPROVED' }], [], 'HO_APPROVED'],
    ['rejected + ASM approved (app+manual) → furthest ASM_APPROVED', [{ status: 'REJECTED', hoReviewStatus: 'NONE' }, { status: 'APPROVED', hoReviewStatus: 'PENDING' }], [], 'ASM_APPROVED'],
    ['install SUBMITTED → INSTALLED', [{ status: 'APPROVED', hoReviewStatus: 'APPROVED' }], [{ status: 'SUBMITTED' }], 'INSTALLED'],
    ['install AUDIT_REJECTED awaiting HO (PENDING) → INSTALLED', [{ status: 'APPROVED', hoReviewStatus: 'APPROVED' }], [{ status: 'AUDIT_REJECTED', hoReviewStatus: 'PENDING' }], 'INSTALLED'],
    ['install AUDIT_REJECTED + HO REJECTED (upheld) → INSTALLED', [{ status: 'APPROVED', hoReviewStatus: 'APPROVED' }], [{ status: 'AUDIT_REJECTED', hoReviewStatus: 'REJECTED' }], 'INSTALLED'],
    ['install AUDIT_REJECTED + HO APPROVED (overruled) → AUDITED (= badge)', [{ status: 'APPROVED', hoReviewStatus: 'APPROVED' }], [{ status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED' }], 'AUDITED'],
    ['any AUDIT_APPROVED install → AUDITED', [], [{ status: 'AUDIT_REJECTED', hoReviewStatus: 'REJECTED' }, { status: 'AUDIT_APPROVED', hoReviewStatus: 'NONE' }], 'AUDITED'],
  ])('%s', (_l, recces, installs, stage) => {
    expect(GEO_STAGES[geoStageIndex(recces as never, installs as never)]).toBe(stage);
    expect(GEO_STAGES[expected(recces as never, installs as never)]).toBe(stage);
  });

  it('the SQL CASE is generated from the same rules (first match wins, literal-only)', () => {
    expect(RECCE_RANK_SQL.sql).toBe(
      `CASE WHEN r."status" = 'REJECTED' THEN 1 WHEN r."hoReviewStatus" = 'APPROVED' THEN 3 WHEN r."status" = 'APPROVED' THEN 2 ELSE 1 END`,
    );
    // The install rank embeds the SHARED outcome predicate (common/install-outcome).
    expect(INSTALL_RANK_SQL.sql).toBe(
      `CASE WHEN (i."status" = 'AUDIT_APPROVED' OR (i."status" = 'AUDIT_REJECTED' AND i."hoReviewStatus" = 'APPROVED')) THEN 5 ELSE 4 END`,
    );
    expect(INSTALL_RANK_SQL.values).toEqual([]);
    expect(RECCE_RANK_SQL.values).toEqual([]);
  });
});

describe('geo-stage — scope predicate mirrors resolveScope().site', () => {
  const base = { clientId: undefined as string | undefined, vendorId: null as string | null, isAsm: false, asmUserId: 'u1' };

  it('tenant admin → clientId only', () => {
    const q = geoSiteScopeSql({ ...base, clientId: 'c1' });
    expect(q.sql).toBe('"clientId" = ?');
    expect(q.values).toEqual(['c1']);
  });
  it('vendor fleet → clientId AND vendorId', () => {
    const q = geoSiteScopeSql({ ...base, clientId: 'c1', vendorId: 'v-7' });
    expect(q.sql).toBe('"clientId" = ? AND "vendorId" = ?');
    expect(q.values).toEqual(['c1', 'v-7']);
  });
  it('ASM → clientId AND asmUserId', () => {
    const q = geoSiteScopeSql({ ...base, clientId: 'c1', isAsm: true, asmUserId: 'asm-1' });
    expect(q.sql).toBe('"clientId" = ? AND "asmUserId" = ?');
    expect(q.values).toEqual(['c1', 'asm-1']);
  });
  it('un-assumed platform owner → TRUE (platform-wide, as today)', () => {
    expect(geoSiteScopeSql(base).sql).toBe('TRUE');
  });

  it('geoSql: parameterised scope + coords filter; recce=LEFT JOIN installs, install=INNER JOIN; LIMIT bound', () => {
    const recce = geoSql({ ...base, clientId: 'c1', vendorId: 'v-7' }, 'recce', 50_001);
    expect(recce.sql).toContain('"lat" IS NOT NULL AND "lng" IS NOT NULL');
    expect(recce.sql).toMatch(/LEFT JOIN ir ON/);
    expect(recce.values).toEqual(['c1', 'v-7', 50_001]);
    const inst = geoSql({ ...base, clientId: 'c1' }, 'install', 50_001);
    expect(inst.sql).toMatch(/\nJOIN ir ON/);
    expect(inst.sql).not.toMatch(/LEFT JOIN ir/);
  });
});

describe('geo-stage — payload', () => {
  it('compact tuples, total from the window count, truncation past the cap', () => {
    const rows = [
      { id: 'a', lat: 12.9, lng: 77.6, stage: 5, total: 3 },
      { id: 'b', lat: 1, lng: 2, stage: 0, total: 3 },
      { id: 'c', lat: 3, lng: 4, stage: 1, total: 3 },
    ];
    expect(geoPayload(rows, 2)).toEqual({
      stages: [...GEO_STAGES],
      points: [['a', 12.9, 77.6, 5], ['b', 1, 2, 0]],
      total: 3,
      truncated: true,
    });
    expect(geoPayload(rows, 3).truncated).toBe(false);
    expect(geoPayload([], 3)).toEqual({ stages: [...GEO_STAGES], points: [], total: 0, truncated: false });
  });
});
