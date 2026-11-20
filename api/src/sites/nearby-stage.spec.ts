import { recceNearbyStage, siteNearbyStage, type NearbyStageRecce } from './nearby-stage';

const r = (status: string, hoReviewStatus = 'NONE', installation: unknown = null): NearbyStageRecce => ({
  status, hoReviewStatus, installation,
});

describe('nearby-stage — the field map\'s 4 execution buckets', () => {
  describe('recceNearbyStage (one recce)', () => {
    it.each([
      ['APP SUBMITTED, awaiting ASM', r('SUBMITTED', 'NONE'), 'IN_REVIEW'],
      ['MANUAL / re-capture SUBMITTED, awaiting HO', r('SUBMITTED', 'PENDING'), 'IN_REVIEW'],
      ['ASM-approved, awaiting HO', r('APPROVED', 'PENDING'), 'IN_REVIEW'],
      ['ASM + HO approved, no install', r('APPROVED', 'APPROVED'), 'INSTALLATION_PENDING'],
      ['HO-rejected (sent back for re-capture)', r('REJECTED', 'REJECTED'), 'RECCE_PENDING'],
      ['ASM-final-rejected APP (manual still possible)', r('REJECTED', 'NONE'), 'RECCE_PENDING'],
      ['defensive: HO APPROVED on a non-APPROVED status is not installable', r('SUBMITTED', 'APPROVED'), 'IN_REVIEW'],
      ['installation exists (submitted)', r('APPROVED', 'APPROVED', { id: 'i1' }), 'INSTALLED'],
    ])('%s → %s', (_l, recce, want) => {
      expect(recceNearbyStage(recce)).toBe(want);
    });
  });

  describe('siteNearbyStage (outlet = outstanding work first)', () => {
    it('no recces → Recce pending', () => {
      expect(siteNearbyStage([])).toBe('RECCE_PENDING');
    });
    it('only rejected recces (HO-rejected app + ASM-final + HO-rejected manual) → Recce pending', () => {
      expect(siteNearbyStage([r('REJECTED', 'REJECTED'), r('REJECTED', 'NONE')])).toBe('RECCE_PENDING');
    });
    it('rejected app + manual awaiting HO → In review', () => {
      expect(siteNearbyStage([r('REJECTED', 'NONE'), r('SUBMITTED', 'PENDING')])).toBe('IN_REVIEW');
    });
    it('in review + fully approved → Installation pending (order-independent)', () => {
      expect(siteNearbyStage([r('SUBMITTED'), r('APPROVED', 'APPROVED')])).toBe('INSTALLATION_PENDING');
      expect(siteNearbyStage([r('APPROVED', 'APPROVED'), r('SUBMITTED')])).toBe('INSTALLATION_PENDING');
    });
    it('a recce ready to install beats an existing installation (installed outlet + newer approved manual recce)', () => {
      expect(siteNearbyStage([
        r('APPROVED', 'APPROVED'), r('REJECTED', 'REJECTED'), r('SUBMITTED', 'PENDING'),
        r('APPROVED', 'APPROVED', { id: 'i1' }),
      ])).toBe('INSTALLATION_PENDING');
      expect(siteNearbyStage([r('APPROVED', 'APPROVED', { id: 'i1' }), r('APPROVED', 'APPROVED')])).toBe('INSTALLATION_PENDING');
    });
    it('a recce in review beats an existing installation (order-independent)', () => {
      expect(siteNearbyStage([r('APPROVED', 'APPROVED', { id: 'i1' }), r('SUBMITTED', 'PENDING')])).toBe('IN_REVIEW');
      expect(siteNearbyStage([r('APPROVED', 'PENDING'), r('APPROVED', 'APPROVED', { id: 'i1' })])).toBe('IN_REVIEW');
    });
    it('an installation beats old rejected recces (rejections never override progress)', () => {
      expect(siteNearbyStage([
        r('REJECTED', 'REJECTED'), r('APPROVED', 'APPROVED', { id: 'i1' }), r('REJECTED', 'NONE'),
      ])).toBe('INSTALLED');
    });
    it('any installation counts as Installed whatever its audit state (audit-rejected / upheld)', () => {
      expect(siteNearbyStage([r('APPROVED', 'APPROVED', { id: 'i1', auditStatus: 'REJECTED' })])).toBe('INSTALLED');
      expect(siteNearbyStage([r('APPROVED', 'APPROVED', { id: 'i2', auditStatus: 'REJECTION_UPHELD' })])).toBe('INSTALLED');
    });
  });
});
