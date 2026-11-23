import {
  buildOutletExecutionRows,
  buildRecceRow,
  CURATED_COLUMNS,
  columnsForMode,
  dimsLabel,
  totalDimmLabel,
  readPhoto,
  fmtDateTime,
  fmtDate,
  haversineMeters,
  geoLatLngLabel,
  coordLabel,
  recceStatusLabel,
  recceStatusCell,
  auditStatusLabel,
  auditStatusCell,
  remarksLabel,
  outletStatusCell,
  installStatusCell,
  sourceLabel,
  reviewerLabel,
  isPlausibleOrigin,
  mediaHyperlinkTarget,
  REPORT_SORT_KEYS,
  cellSortValue,
  compareSortValues,
  sortKindFor,
  type Cell,
  type RepSite,
  type RepRecce,
  type RepInstallation,
} from './outlet-execution.helper';

// Durable rule: NEVER hardcode a fixed date in a test. All timestamps are derived from `now` so the
// suite is stable whatever day it runs (fmtDateTime just formats; no assertion pins a calendar date).
const now = new Date();
const daysAgo = (d: number): Date => new Date(now.getTime() - d * 86_400_000);

// Per-element photo shutter times (ISO strings, as stored in the geo blob) — distinct per element.
const EL1_CAPTURED = '2026-09-01T05:30:00Z'; // 11:00 IST
const EL2_CAPTURED = '2026-09-02T06:30:00Z'; // 12:00 IST next day
const EL1_INSTALL_CAPTURED = '2026-09-05T05:30:00Z';

// ── The exact 57-column contract (owner's Book3 spec §2 + Beat/Address/Pincode; the 4 per-element
//    Recce/Installation ID columns replaced by Recce Done By + Installation Done By 2026-11-23), in order ──

const EXPECTED_HEADERS = [
  'Region',
  'State',
  'Cluster',
  'ASM Id',
  'RS Code',
  'RS Name',
  'Outlet Code',
  'Outlet Name',
  'Name to be Printed',
  'Beat Name',
  'Outlet Status',
  'Address',
  'Pincode',
  'Lat',
  'Long',
  'Outlet Upload Date',
  'Vendor',
  'Source',
  'Recce Status',
  'Recce Done By',
  'Element 1 Recce',
  'Element 1 Dimm (LXH) / Unit',
  'Element 1 Total Dimm(sqft)/unit',
  'Element 1 Recce Date',
  'Element 1 Recce Lat Long',
  'Element 2 Recce',
  'Element 2 Dimm (LXH) / Unit',
  'Element 2 Total Dimm(sqft)/unit',
  'Element 2 Recce Date',
  'Element 2 Recce Lat Long',
  'Installation Status',
  'Installation Done By',
  'Element 1 Installation Date',
  'Element 1 Installation Lat Long',
  'Element 2 Installation Date',
  'Element 2 Installation Lat Long',
  'Element 1 Recce Variation Distance',
  'Element 2 Recce Variation Distance',
  'Element 1 Installation Variation Distance',
  'Element 2 Installation Variation Distance',
  'ASM Approval Date',
  'ASM Approved By',
  'HO Approval Date',
  'HO Approval By',
  'Audit Approval Date',
  'Audit Approval By',
  'Audit Status',
  'Element 1 Audited',
  'Element 2 Audited',
  'Install HO Approval Date',
  'Install HO Approval By',
  'Direct Installation',
  'Remarks',
  'Element 1 Recce Image',
  'Element 2 Recce Image',
  'Element 1 Install Image',
  'Element 2 Install Image',
];

describe('CURATED_COLUMNS — the 57-column Outlet Execution contract', () => {
  it('lists the headers in EXACTLY the contract order', () => {
    expect(CURATED_COLUMNS.map((c) => c.label)).toEqual(EXPECTED_HEADERS);
  });

  it('places Beat Name / Address / Pincode exactly per the owner spec (2026-11-18)', () => {
    const labels = CURATED_COLUMNS.map((c) => c.label);
    const i = labels.indexOf('Outlet Name');
    expect(labels.slice(i, i + 10)).toEqual([
      'Outlet Name', 'Name to be Printed', 'Beat Name', 'Outlet Status', 'Address', 'Pincode',
      'Lat', 'Long', 'Outlet Upload Date', 'Vendor',
    ]);
    const byKey = Object.fromEntries(CURATED_COLUMNS.map((c) => [c.key, c]));
    expect(byKey.beatName).toMatchObject({ label: 'Beat Name', group: 'outlet' });
    expect(byKey.address).toMatchObject({ label: 'Address', group: 'location' });
    expect(byKey.pincode).toMatchObject({ label: 'Pincode', group: 'location' });
  });

  it('the outlet + location header groups stay contiguous (the grouped 2-row header never splits them)', () => {
    const groups = CURATED_COLUMNS.map((c) => c.group);
    for (const g of ['outlet', 'location'] as const) {
      const first = groups.indexOf(g);
      const last = groups.lastIndexOf(g);
      expect(groups.slice(first, last + 1).every((x) => x === g)).toBe(true);
    }
  });

  it('has 57 columns, none pinned, none excel-only (the full layout renders everywhere)', () => {
    expect(CURATED_COLUMNS).toHaveLength(57);
    expect(CURATED_COLUMNS.every((c) => !c.pinned && !c.excelOnly)).toBe(true);
  });

  it('"Recce Done By" sits right after Recce Status, "Installation Done By" right after Installation Status (2026-11-23)', () => {
    const keys = CURATED_COLUMNS.map((c) => c.key);
    expect(keys[keys.indexOf('recceStatus') + 1]).toBe('recceDoneBy');
    expect(keys[keys.indexOf('installStatus') + 1]).toBe('installDoneBy');
    const byKey = Object.fromEntries(CURATED_COLUMNS.map((c) => [c.key, c]));
    expect(byKey.recceDoneBy).toMatchObject({ label: 'Recce Done By', group: 'profile' });
    expect(byKey.installDoneBy).toMatchObject({ label: 'Installation Done By', group: 'install' });
    // The 4 internal-row-id columns are gone (and so no longer sortable).
    for (const k of ['el1RecceId', 'el2RecceId', 'el1InstallId', 'el2InstallId']) {
      expect(keys).not.toContain(k);
      expect(REPORT_SORT_KEYS).not.toContain(k);
    }
    expect(REPORT_SORT_KEYS).toEqual(expect.arrayContaining(['recceDoneBy', 'installDoneBy']));
  });

  it('the Done-By columns land inside a contiguous run of their group (grouped header never splits)', () => {
    const groups = CURATED_COLUMNS.map((c) => c.group);
    const i = groups.indexOf('profile');
    expect(groups.slice(i, i + 3)).toEqual(['profile', 'profile', 'profile']); // Source, Recce Status, Recce Done By
    expect(groups.lastIndexOf('profile')).toBe(i + 2);
    const s = groups.indexOf('install');
    expect(groups[s + 1]).toBe('install'); // Installation Status, Installation Done By
  });

  it('every column key is unique', () => {
    const keys = CURATED_COLUMNS.map((c) => c.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('columnsForMode returns the SAME full contract for both modes', () => {
    expect(columnsForMode('recce')).toBe(CURATED_COLUMNS);
    expect(columnsForMode('installed')).toBe(CURATED_COLUMNS);
  });
});

// ── Pure formatters ─────────────────────────────────────────────────────────────────────────

describe('outlet-execution formatters', () => {
  it('dimsLabel renders "w × h unit", or "NA" when absent/malformed/unit', () => {
    expect(dimsLabel({ width: 24, height: 12, unit: 'in' })).toBe('24 × 12 in');
    expect(dimsLabel({ width: 2.5, height: 1.5, unit: 'ft' })).toBe('2.5 × 1.5 ft');
    expect(dimsLabel({ width: 24, height: 12 })).toBe('24 × 12'); // no unit
    expect(dimsLabel({ width: 24 })).toBe('NA'); // missing height
    expect(dimsLabel(null)).toBe('NA'); // UNIT element stores null
    expect(dimsLabel('garbage')).toBe('NA');
  });

  it('totalDimmLabel computes sq ft for DIMENSION (unit-normalised) and "1" for UNIT', () => {
    expect(totalDimmLabel({ width: 2, height: 3, unit: 'ft' }, 'DIMENSION')).toBe('6');
    // 24in × 12in → 2ft × 1ft → 2 sq ft (unit normalised to feet, like the recce cap math).
    expect(totalDimmLabel({ width: 24, height: 12, unit: 'in' }, 'DIMENSION')).toBe('2');
    expect(totalDimmLabel({ width: 2.5, height: 2, unit: 'ft' }, 'DIMENSION')).toBe('5');
    expect(totalDimmLabel(null, 'UNIT')).toBe('1'); // UNIT → one unit per line
    expect(totalDimmLabel({ width: 2, height: 3, unit: 'ft' }, 'UNIT')).toBe('1'); // UNIT ignores dims
    expect(totalDimmLabel(null, 'DIMENSION')).toBe(''); // no dims, not a unit → blank
  });

  it('readPhoto pulls key + geotag + capturedAt defensively', () => {
    expect(readPhoto({ key: 'k', geo: { lat: 1.5, lng: 2.5, capturedAt: EL1_CAPTURED } })).toEqual({
      key: 'k', lat: 1.5, lng: 2.5, capturedAt: EL1_CAPTURED,
    });
    expect(readPhoto({ key: 'k', geo: { lat: 1.5, lng: 2.5 } })).toEqual({ key: 'k', lat: 1.5, lng: 2.5 });
    expect(readPhoto({ key: 'k' })).toEqual({ key: 'k' });
    expect(readPhoto('legacy-key')).toEqual({ key: 'legacy-key' });
    expect(readPhoto(null)).toEqual({ key: '' });
    expect(readPhoto({ key: 'k', geo: { lat: 'x', lng: 2 } })).toEqual({ key: 'k', lng: 2 });
  });

  it('geoLatLngLabel / coordLabel format to 6 dp or "" when absent', () => {
    expect(geoLatLngLabel(19.2401, 73.1301)).toBe('19.240100, 73.130100');
    expect(geoLatLngLabel(19.2401, null)).toBe('');
    expect(geoLatLngLabel(null, null)).toBe('');
    expect(coordLabel(19.24)).toBe('19.240000');
    expect(coordLabel(null)).toBe('');
  });

  it('haversineMeters: 0 at the same point, null when a coordinate is missing, positive otherwise', () => {
    expect(haversineMeters(19.24, 73.13, { lat: 19.24, lng: 73.13 })).toBe(0);
    expect(haversineMeters(null, 73.13, { lat: 19.24, lng: 73.13 })).toBeNull();
    expect(haversineMeters(19.24, 73.13, { lat: 19.24 })).toBeNull();
    expect(haversineMeters(19.24, 73.13, null)).toBeNull();
    const d = haversineMeters(19.24, 73.13, { lat: 19.2401, lng: 73.1301 });
    expect(d).not.toBeNull();
    expect(d!).toBeGreaterThan(0);
    expect(d!).toBeLessThan(50); // ~0.0001° ≈ a few metres each axis
  });

  it('fmtDateTime / fmtDate format IST, or "" for absent/invalid', () => {
    expect(fmtDateTime(null)).toBe('');
    expect(fmtDateTime('not-a-date')).toBe('');
    expect(fmtDateTime(new Date('2026-08-28T02:30:00Z'))).toBe('28-08-2026 08:00'); // +5:30 IST
    expect(fmtDate(new Date('2026-08-28T02:30:00Z'))).toBe('28-08-2026');
    expect(fmtDate(null)).toBe('');
  });

  it('sourceLabel maps the recce entry path', () => {
    expect(sourceLabel(null)).toBe('');
    expect(sourceLabel({ recceMode: 'APP' } as RepRecce)).toBe('App');
    expect(sourceLabel({ recceMode: 'MANUAL' } as RepRecce)).toBe('Manual');
  });

  it('reviewerLabel prefers name, falls back to promoterCode, else blank', () => {
    expect(reviewerLabel({ name: 'Hari HO' })).toBe('Hari HO');
    expect(reviewerLabel({ name: null, promoterCode: 'HO9' })).toBe('HO9');
    expect(reviewerLabel({ name: '  ', promoterCode: 'HO9' })).toBe('HO9');
    expect(reviewerLabel(null)).toBe('');
    expect(reviewerLabel({})).toBe('');
  });
});

// ── Status mappers (owner vocabulary) ──────────────────────────────────────────────────────────

describe('recceStatusLabel / recceStatusCell — owner vocabulary', () => {
  const r = (over: Partial<RepRecce>): RepRecce =>
    ({ status: 'SUBMITTED', hoReviewStatus: 'NONE', ...over } as RepRecce);

  it('Not started when there is no recce', () => {
    expect(recceStatusLabel(null)).toBe('Not started');
    expect(recceStatusCell(null)).toEqual({ t: 'status', v: 'Not started', tone: 'neutral' });
  });
  it('Pending while awaiting ASM (SUBMITTED + hoReviewStatus NONE)', () => {
    expect(recceStatusLabel(r({ status: 'SUBMITTED', hoReviewStatus: 'NONE' }))).toBe('Pending');
    expect(recceStatusCell(r({ status: 'SUBMITTED', hoReviewStatus: 'NONE' }))).toEqual({ t: 'status', v: 'Pending', tone: 'pending' });
  });
  it('In-process while awaiting HO (hoReviewStatus PENDING — incl. a MANUAL recce)', () => {
    expect(recceStatusLabel(r({ status: 'APPROVED', hoReviewStatus: 'PENDING' }))).toBe('In-process');
    expect(recceStatusLabel(r({ recceMode: 'MANUAL', status: 'SUBMITTED', hoReviewStatus: 'PENDING' }))).toBe('In-process');
  });
  it('Approved once HO signed off', () => {
    expect(recceStatusLabel(r({ status: 'APPROVED', hoReviewStatus: 'APPROVED' }))).toBe('Approved');
    expect(recceStatusCell(r({ status: 'APPROVED', hoReviewStatus: 'APPROVED' }))).toEqual({ t: 'status', v: 'Approved', tone: 'approved' });
  });
  it('Rejected (even when an HO reject also set status)', () => {
    expect(recceStatusLabel(r({ status: 'REJECTED', hoReviewStatus: 'REJECTED' }))).toBe('Rejected');
  });
});

describe('auditStatusLabel / installStatusCell', () => {
  it('audit status: blank without an installation; Pending / Audit Completed / Rejected otherwise', () => {
    expect(auditStatusLabel(null)).toBe('');
    expect(auditStatusLabel({ status: 'SUBMITTED' } as RepInstallation)).toBe('Pending');
    expect(auditStatusLabel({ status: 'AUDIT_APPROVED' } as RepInstallation)).toBe('Audit Completed');
    expect(auditStatusLabel({ status: 'AUDIT_REJECTED' } as RepInstallation)).toBe('Rejected');
  });
  it('HO overruled the audit reject: keeps the raw audit outcome but reads "Rejected (overruled by HO)" in a non-red tone', () => {
    const inst = { status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED' } as RepInstallation;
    expect(auditStatusLabel(inst)).toBe('Rejected (overruled by HO)');
    expect(auditStatusCell(inst)).toEqual({ t: 'status', v: 'Rejected (overruled by HO)', tone: 'neutral' });
    // HO pending / upheld stay a plain red Rejected.
    for (const ho of ['PENDING', 'REJECTED', 'NONE']) {
      expect(auditStatusCell({ status: 'AUDIT_REJECTED', hoReviewStatus: ho } as RepInstallation)).toEqual({
        t: 'status', v: 'Rejected', tone: 'rejected',
      });
    }
  });
  it('installation status: Installed when present, Not installed when absent', () => {
    expect(installStatusCell(null)).toEqual({ t: 'status', v: 'Not installed', tone: 'pending' });
    expect(installStatusCell({ status: 'SUBMITTED' } as RepInstallation)).toEqual({ t: 'status', v: 'Installed', tone: 'approved' });
  });
});

describe('outletStatusCell — Site.status → chip + tone', () => {
  it('maps ACTIVE/INACTIVE/SUSPENDED + an unknown value', () => {
    expect(outletStatusCell('ACTIVE')).toEqual({ t: 'status', v: 'Active', tone: 'approved' });
    expect(outletStatusCell('INACTIVE')).toEqual({ t: 'status', v: 'Inactive', tone: 'neutral' });
    expect(outletStatusCell('SUSPENDED')).toEqual({ t: 'status', v: 'Suspended', tone: 'rejected' });
    expect(outletStatusCell(null)).toEqual({ t: 'status', v: 'Unknown', tone: 'neutral' });
    expect(outletStatusCell('ARCHIVED')).toEqual({ t: 'status', v: 'ARCHIVED', tone: 'neutral' });
  });
});

describe('remarksLabel — active rejection reason(s) + stage', () => {
  it('an audit reject reads "Audit: <reason>" (the owner example)', () => {
    expect(
      remarksLabel(null, { status: 'AUDIT_REJECTED', rejectionReasonCode: 'WRONG_POSM' } as RepInstallation),
    ).toBe('Audit: Wrong POSM');
  });
  it('an HO-overruled audit reject keeps the auditor reason but marks it overruled (not an active rejection)', () => {
    expect(
      remarksLabel(null, { status: 'AUDIT_REJECTED', hoReviewStatus: 'APPROVED', rejectionReasonCode: 'WRONG_POSM' } as RepInstallation),
    ).toBe('Audit (overruled by HO): Wrong POSM');
  });
  it('a recce reject reads "Recce: <reason>"', () => {
    expect(
      remarksLabel({ status: 'REJECTED', rejectionReasonCode: 'BLURRY' } as RepRecce, null),
    ).toBe('Recce: Blurry');
  });
  it('concatenates multiple active rejections with "; " across stages', () => {
    const recce = { status: 'REJECTED', rejectionReasonCode: 'WRONG_SITE' } as RepRecce;
    const inst = { status: 'AUDIT_REJECTED', rejectionReason: 'Freehand note', hoReviewStatus: 'REJECTED', hoRejectionReason: 'HO upheld' } as RepInstallation;
    expect(remarksLabel(recce, inst)).toBe('Recce: Wrong Site; Audit: Freehand note; Install HO: HO upheld');
  });
  it('is blank when nothing is currently rejected', () => {
    expect(remarksLabel({ status: 'APPROVED', hoReviewStatus: 'APPROVED' } as RepRecce, { status: 'AUDIT_APPROVED' } as RepInstallation)).toBe('');
  });

  it('HO-rejected element change (terminal, owner 2026-11-07): Remarks = HO remarks only, Audit Status = Rejected', () => {
    // The terminal shape rejectReclassify writes: no auditor sign-off / reason, HO remarks in hoRejectionReason.
    const inst = {
      status: 'AUDIT_REJECTED',
      hoReviewStatus: 'REJECTED',
      hoRejectionReason: 'Wrong element installed',
      rejectionReasonCode: null,
      rejectionReason: null,
      auditedBy: null,
      auditedAt: null,
    } as RepInstallation;
    expect(remarksLabel({ status: 'APPROVED', hoReviewStatus: 'APPROVED' } as RepRecce, inst)).toBe(
      'Install HO: Wrong element installed',
    );
    expect(auditStatusLabel(inst)).toBe('Rejected');
  });

  it('FIX 5: an HO-stage recce reject (status REJECTED, reason in HO fields) reads "HO: …" with NO dangling "Recce:" token', () => {
    const recce = {
      status: 'REJECTED',
      hoReviewStatus: 'REJECTED',
      rejectionReasonCode: null,
      rejectionReason: null,
      hoRejectionReasonCode: null,
      hoRejectionReason: 'Outlet closed',
    } as unknown as RepRecce;
    const out = remarksLabel(recce, null);
    expect(out).toBe('HO: Outlet closed');
    expect(out).not.toContain('Recce:');
  });
});

// ── xlsx photo hyperlink target (absolute app-origin URL + validation + fallback) ───────────────

describe('isPlausibleOrigin', () => {
  it('accepts a bare http(s)://host[:port], rejects anything else', () => {
    expect(isPlausibleOrigin('https://app.kwality.in')).toBe(true);
    expect(isPlausibleOrigin('http://localhost:3000')).toBe(true);
    expect(isPlausibleOrigin(' https://app.kwality.in ')).toBe(true);
    expect(isPlausibleOrigin('')).toBe(false);
    expect(isPlausibleOrigin(undefined)).toBe(false);
    expect(isPlausibleOrigin('app.kwality.in')).toBe(false);
    expect(isPlausibleOrigin('https://app.kwality.in/reports')).toBe(false);
    expect(isPlausibleOrigin('javascript:alert(1)')).toBe(false);
  });
});

describe('mediaHyperlinkTarget', () => {
  it('makes the link ABSOLUTE on the app origin + /api surface, remapping /v1 → /api', () => {
    expect(mediaHyperlinkTarget('/v1/media/view?key=r1', 'https://app.kwality.in')).toBe('https://app.kwality.in/api/media/view?key=r1');
    expect(mediaHyperlinkTarget('/v1/media/view?key=r1', 'https://app.kwality.in/')).toBe('https://app.kwality.in/api/media/view?key=r1');
    expect(mediaHyperlinkTarget('/api/media/view?key=r1', 'http://localhost:3000')).toBe('http://localhost:3000/api/media/view?key=r1');
  });
  it('DEGRADES to the relative view-path when the origin is absent or invalid', () => {
    expect(mediaHyperlinkTarget('/v1/media/view?key=r1', undefined)).toBe('/v1/media/view?key=r1');
    expect(mediaHyperlinkTarget('/v1/media/view?key=r1', 'not-an-origin')).toBe('/v1/media/view?key=r1');
    expect(mediaHyperlinkTarget('/v1/media/view?key=r1', 'https://evil.test/path')).toBe('/v1/media/view?key=r1');
  });
});

// ── Row-builder fixtures ──────────────────────────────────────────────────────────────────────

/** A fully-populated APP recce: 2 elements (slot-1 DIMENSION installed, slot-2 UNIT installed), with
 *  per-element photo geo incl. capturedAt, approvals through recce-HO + audit + install-HO. */
const fullRecce = (): RepRecce => ({
  id: 'recA',
  recceMode: 'APP',
  status: 'APPROVED',
  hoReviewStatus: 'APPROVED',
  observedOutletName: 'As Observed Name',
  capturedAt: daysAgo(4),
  receivedAt: daysAgo(4),
  reviewedAt: daysAgo(3),
  hoReviewedAt: daysAgo(2),
  submittedBy: { promoterCode: 'P100' },
  approvedBy: { name: 'Asha ASM' },
  hoReviewedBy: { name: 'Hari HO' },
  installation: {
    status: 'AUDIT_APPROVED',
    capturedAt: daysAgo(1),
    receivedAt: daysAgo(1),
    submittedBy: { promoterCode: 'INST9' },
    auditedBy: { name: 'Auditor A' },
    auditedAt: now,
    hoReviewStatus: 'APPROVED',
    hoReviewedBy: { name: 'HO Install' },
    hoReviewedAt: now,
    isDirect: true,
  },
  posms: [
    {
      id: 'rp1', slotNo: 1, posmType: { name: 'Standard Board', measurement: 'DIMENSION' },
      dimensions: { width: 2, height: 3, unit: 'ft' },
      photo: { key: 'r1', geo: { lat: 19.2401, lng: 73.1301, capturedAt: EL1_CAPTURED } },
      installPosm: {
        id: 'ip1',
        photo: { key: 'i1', geo: { lat: 19.2402, lng: 73.1302, capturedAt: EL1_INSTALL_CAPTURED } },
        distanceFromRecce: 4.5,
      },
    },
    {
      id: 'rp2', slotNo: 2, posmType: { name: 'Danglers', measurement: 'UNIT' },
      dimensions: null,
      photo: { key: 'r2', geo: { lat: 19.2500, lng: 73.1400, capturedAt: EL2_CAPTURED } },
      installPosm: {
        id: 'ip2',
        photo: { key: 'i2', geo: { lat: 19.2501, lng: 73.1401 } }, // no capturedAt → falls back to install.capturedAt
        distanceFromRecce: 7.2,
      },
    },
  ],
});

const fullSite = (over: Partial<RepSite> = {}): RepSite => ({
  id: 'siteA', code: 'A8', name: 'Kalyan Mega Mart',
  region: 'West', state: 'MH', cluster: 'Thane', town: 'Kalyan',
  rsCode: 'WB2.09', rsName: 'Das', asmIdCode: 'ASM-77', channel: 'GT',
  beatName: 'Kalyan West Beat', address: '12 Station Rd, Kalyan', pincode: '421301',
  lat: 19.2400, lng: 73.1300, createdAt: new Date('2026-08-01T00:00:00Z'),
  status: 'ACTIVE', vendor: { name: 'Prime Fleet' },
  recces: [fullRecce()],
  ...over,
});

describe('buildOutletExecutionRows / buildRecceRow — a fully-populated 2-element installed row', () => {
  const row = () => buildOutletExecutionRows(fullSite())[0];

  it('yields one row whose cells cover EXACTLY the 57 column keys', () => {
    const rows = buildOutletExecutionRows(fullSite());
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('recA');
    expect(Object.keys(rows[0].cells).sort()).toEqual(CURATED_COLUMNS.map((c) => c.key).sort());
  });

  it('a walk-in provisional MAN- code is exported as "Provisional — Outlet ID pending"; the row key stays raw', () => {
    const s = fullSite();
    s.code = 'MAN-d966530a-d8ac-4a78-aa13-6ceee222382a';
    const r = buildOutletExecutionRows(s)[0];
    expect(r.cells.outletCode).toEqual({ t: 'text', v: 'Provisional — Outlet ID pending · ref d966530a' });
    expect(r.outletCode).toBe('MAN-d966530a-d8ac-4a78-aa13-6ceee222382a'); // selection / PPT key
  });

  it('an INACTIVE provisional outlet (orphan after HO attach) never claims an Outlet ID is pending', () => {
    const s = fullSite();
    s.code = 'MAN-d966530a-d8ac-4a78-aa13-6ceee222382a';
    s.status = 'INACTIVE';
    const r = buildOutletExecutionRows(s)[0];
    expect(r.cells.outletCode).toEqual({ t: 'text', v: 'Provisional walk-in (inactive) · ref d966530a' });
  });

  it('maps the outlet-master + "Name to be Printed" + upload date + status columns', () => {
    const { cells } = row();
    expect(cells.region).toEqual({ t: 'text', v: 'West' });
    expect(cells.state).toEqual({ t: 'text', v: 'MH' });
    expect(cells.cluster).toEqual({ t: 'text', v: 'Thane' });
    expect(cells.asmId).toEqual({ t: 'text', v: 'ASM-77' }); // ASM Id passthrough
    expect(cells.rsCode).toEqual({ t: 'text', v: 'WB2.09' });
    expect(cells.rsName).toEqual({ t: 'text', v: 'Das' });
    expect(cells.outletCode).toEqual({ t: 'text', v: 'A8' });
    expect(cells.outletName).toEqual({ t: 'text', v: 'Kalyan Mega Mart' });
    expect(cells.nameToPrint).toEqual({ t: 'text', v: 'As Observed Name' });
    expect(cells.beatName).toEqual({ t: 'text', v: 'Kalyan West Beat' });
    expect(cells.outletStatus).toEqual({ t: 'status', v: 'Active', tone: 'approved' });
    expect(cells.address).toEqual({ t: 'text', v: '12 Station Rd, Kalyan' });
    expect(cells.pincode).toEqual({ t: 'text', v: '421301' });
    expect(cells.lat).toEqual({ t: 'text', v: '19.240000' });
    expect(cells.lng).toEqual({ t: 'text', v: '73.130000' });
    expect(cells.outletUploadDate).toEqual({ t: 'text', v: '01-08-2026' });
    expect(cells.vendor).toEqual({ t: 'text', v: 'Prime Fleet' });
    expect(cells.source).toEqual({ t: 'text', v: 'App' });
    expect(cells.recceStatus).toEqual({ t: 'status', v: 'Approved', tone: 'approved' });
  });

  it('per-element RECCE columns differ between slot 1 and slot 2 (date / lat-long)', () => {
    const { cells } = row();
    // Element 1 (DIMENSION).
    expect(cells.el1Type).toEqual({ t: 'text', v: 'Standard Board' });
    expect(cells.el1Dims).toEqual({ t: 'text', v: '2 × 3 ft' });
    expect(cells.el1TotalDimm).toEqual({ t: 'text', v: '6' });
    expect(cells.el1RecceDate).toEqual({ t: 'text', v: fmtDateTime(EL1_CAPTURED) });
    expect(cells.el1RecceLatLong).toEqual({ t: 'text', v: '19.240100, 73.130100' });
    // Element 2 (UNIT).
    expect(cells.el2Type).toEqual({ t: 'text', v: 'Danglers' });
    expect(cells.el2Dims).toEqual({ t: 'text', v: 'NA' });
    expect(cells.el2TotalDimm).toEqual({ t: 'text', v: '1' });
    expect(cells.el2RecceDate).toEqual({ t: 'text', v: fmtDateTime(EL2_CAPTURED) });
    expect(cells.el2RecceLatLong).toEqual({ t: 'text', v: '19.250000, 73.140000' });
    // The two differ.
    expect(cells.el1RecceDate).not.toEqual(cells.el2RecceDate);
    expect(cells.el1RecceLatLong).not.toEqual(cells.el2RecceLatLong);
  });

  it('per-element INSTALLATION columns (date falls back to the install capture time when a photo has no geo time)', () => {
    const { cells } = row();
    expect(cells.installStatus).toEqual({ t: 'status', v: 'Installed', tone: 'approved' });
    expect(cells.el1InstallDate).toEqual({ t: 'text', v: fmtDateTime(EL1_INSTALL_CAPTURED) });
    expect(cells.el1InstallLatLong).toEqual({ t: 'text', v: '19.240200, 73.130200' });
    expect(cells.el1InstallVar).toEqual({ t: 'text', v: '4.5 m' });
    // Element 2's install photo carried no capturedAt → the installation's capturedAt is used.
    expect(cells.el2InstallDate).toEqual({ t: 'text', v: fmtDateTime(daysAgo(1)) });
    expect(cells.el2InstallLatLong).toEqual({ t: 'text', v: '19.250100, 73.140100' });
    // The internal row ids are no longer report columns (replaced by the Done-By columns).
    for (const k of ['el1RecceId', 'el2RecceId', 'el1InstallId', 'el2InstallId']) expect(cells[k]).toBeUndefined();
  });

  it('"Recce Done By" / "Installation Done By" = each submitter\'s vendor employee ID (promoterCode)', () => {
    const { cells } = row();
    expect(cells.recceDoneBy).toEqual({ t: 'text', v: 'P100' });
    expect(cells.installDoneBy).toEqual({ t: 'text', v: 'INST9' });
  });

  it('a submitter WITHOUT a promoterCode shows "<name> (no employee ID)" — never silently blank', () => {
    const site = fullSite();
    site.recces[0].submittedBy = { promoterCode: null, name: 'Ravi Field' };
    site.recces[0].installation!.submittedBy = { promoterCode: '   ', name: 'Inder Installer' };
    const { cells } = buildRecceRow(site, site.recces[0]);
    expect(cells.recceDoneBy).toEqual({ t: 'text', v: 'Ravi Field (no employee ID)' });
    expect(cells.installDoneBy).toEqual({ t: 'text', v: 'Inder Installer (no employee ID)' });
    // Neither code nor name → still flagged, not blank.
    site.recces[0].submittedBy = { promoterCode: null, name: '' };
    expect(buildRecceRow(site, site.recces[0]).cells.recceDoneBy).toEqual({ t: 'text', v: 'Unknown user (no employee ID)' });
  });

  it('"Installation Done By" is blank (empty) when there is no installation; no submitter → blank text', () => {
    const site = fullSite();
    site.recces[0].installation = null;
    const { cells } = buildRecceRow(site, site.recces[0]);
    expect(cells.installDoneBy).toEqual({ t: 'empty' });
    expect(cells.recceDoneBy).toEqual({ t: 'text', v: 'P100' });
    site.recces[0].submittedBy = null;
    expect(buildRecceRow(site, site.recces[0]).cells.recceDoneBy).toEqual({ t: 'text', v: '' });
    expect(cells.el2InstallVar).toEqual({ t: 'text', v: '7.2 m' });
  });

  it('per-element Recce Variation Distance is populated per element and differs', () => {
    const { cells } = row();
    const v1 = (cells.el1RecceVar as { v: string }).v;
    const v2 = (cells.el2RecceVar as { v: string }).v;
    expect(v1).toMatch(/^\d+(\.\d)? m$/);
    expect(v2).toMatch(/^\d+(\.\d)? m$/);
    expect(v1).not.toBe(v2); // slot 2 is farther from the outlet point than slot 1
  });

  it('approval / audit trail columns', () => {
    const { cells } = row();
    expect(cells.asmApprovalDate).toEqual({ t: 'text', v: fmtDateTime(daysAgo(3)) });
    expect(cells.asmApprovedBy).toEqual({ t: 'text', v: 'Asha ASM' });
    expect(cells.hoApprovalDate).toEqual({ t: 'text', v: fmtDateTime(daysAgo(2)) });
    expect(cells.hoApprovalBy).toEqual({ t: 'text', v: 'Hari HO' });
    expect(cells.auditApprovalDate).toEqual({ t: 'text', v: fmtDateTime(now) });
    expect(cells.auditApprovalBy).toEqual({ t: 'text', v: 'Auditor A' });
    expect(cells.auditStatus).toEqual({ t: 'status', v: 'Audit Completed', tone: 'approved' });
    expect(cells.installHoApprovalDate).toEqual({ t: 'text', v: fmtDateTime(now) });
    expect(cells.installHoApprovalBy).toEqual({ t: 'text', v: 'HO Install' });
    expect(cells.directInstall).toEqual({ t: 'text', v: 'Yes' });
    expect(cells.remarks).toEqual({ t: 'text', v: '' }); // nothing rejected
  });

  it('"Element N Audited" reflects the CURRENT recce element name; per-element photo cells carry key + viewPath', () => {
    const { cells } = row();
    expect(cells.el1Audited).toEqual({ t: 'text', v: 'Standard Board' });
    expect(cells.el2Audited).toEqual({ t: 'text', v: 'Danglers' });
    expect(cells.el1RecceImage).toEqual({ t: 'photo', key: 'r1', viewPath: '/v1/media/view?key=r1', lat: 19.2401, lng: 73.1301 });
    expect(cells.el2RecceImage).toEqual({ t: 'photo', key: 'r2', viewPath: '/v1/media/view?key=r2', lat: 19.2500, lng: 73.1400 });
    expect(cells.el1InstallImage).toEqual({ t: 'photo', key: 'i1', viewPath: '/v1/media/view?key=i1', lat: 19.2402, lng: 73.1302 });
    expect(cells.el2InstallImage).toEqual({ t: 'photo', key: 'i2', viewPath: '/v1/media/view?key=i2', lat: 19.2501, lng: 73.1401 });
  });

  it('a recce photo carries its markup; an un-annotated one has no markup key', () => {
    const site = fullSite();
    const markup = { version: 1, shapes: [{ type: 'rect', x: 0.1, y: 0.2, w: 0.3, h: 0.25 }] };
    site.recces[0].posms[0] = { ...site.recces[0].posms[0], markup };
    const { cells } = buildRecceRow(site, site.recces[0]);
    expect(cells.el1RecceImage).toMatchObject({ t: 'photo', key: 'r1', markup });
    expect('markup' in (cells.el2RecceImage as Record<string, unknown>)).toBe(false);
    // Install photos never carry markup.
    expect('markup' in (cells.el1InstallImage as Record<string, unknown>)).toBe(false);
  });
});

describe('buildRecceRow — edge cases', () => {
  it('Beat Name / Address / Pincode render an EMPTY text cell when null or absent (never "null")', () => {
    const nulled = fullSite({ beatName: null, address: null, pincode: null });
    const a = buildRecceRow(nulled, nulled.recces[0]).cells;
    expect(a.beatName).toEqual({ t: 'text', v: '' });
    expect(a.address).toEqual({ t: 'text', v: '' });
    expect(a.pincode).toEqual({ t: 'text', v: '' });
    const absent = fullSite();
    delete absent.beatName;
    delete absent.address;
    delete absent.pincode;
    const b = buildRecceRow(absent, absent.recces[0]).cells;
    expect(b.beatName).toEqual({ t: 'text', v: '' });
    expect(b.address).toEqual({ t: 'text', v: '' });
    expect(b.pincode).toEqual({ t: 'text', v: '' });
  });

  it('a no-recce ("Not started") row still carries Beat Name / Address / Pincode', () => {
    const { cells } = buildOutletExecutionRows(fullSite({ recces: [] }))[0];
    expect(cells.beatName).toEqual({ t: 'text', v: 'Kalyan West Beat' });
    expect(cells.address).toEqual({ t: 'text', v: '12 Station Rd, Kalyan' });
    expect(cells.pincode).toEqual({ t: 'text', v: '421301' });
  });

  it('"Name to be Printed" falls back to the outlet name when the recce has no observed name', () => {
    const site = fullSite();
    site.recces[0].observedOutletName = null;
    expect(buildRecceRow(site, site.recces[0]).cells.nameToPrint).toEqual({ t: 'text', v: 'Kalyan Mega Mart' });
  });

  it('a no-recce outlet → one "Not started" row with recce/install cells blank but outlet-master cells filled', () => {
    const rows = buildOutletExecutionRows(fullSite({ recces: [] }));
    expect(rows).toHaveLength(1);
    const { id, cells } = rows[0];
    expect(id).toBe('site-siteA');
    expect(cells.recceStatus).toEqual({ t: 'status', v: 'Not started', tone: 'neutral' });
    expect(cells.installStatus).toEqual({ t: 'status', v: 'Not installed', tone: 'pending' });
    // Outlet-master columns still render.
    expect(cells.region).toEqual({ t: 'text', v: 'West' });
    expect(cells.asmId).toEqual({ t: 'text', v: 'ASM-77' });
    expect(cells.nameToPrint).toEqual({ t: 'text', v: 'Kalyan Mega Mart' }); // no recce → site name
    expect(cells.outletUploadDate).toEqual({ t: 'text', v: '01-08-2026' });
    // Recce + install + approval cells are empty.
    for (const k of ['source', 'recceDoneBy', 'el1Type', 'el1RecceImage', 'el2Type', 'asmApprovedBy', 'hoApprovalBy', 'auditApprovalBy', 'installDoneBy', 'el1InstallImage', 'directInstall']) {
      expect(cells[k]).toEqual({ t: 'empty' });
    }
    expect(cells.auditStatus).toEqual({ t: 'empty' });
  });

  it('a single UNIT element recce (no install): Total Dimm "1", Dims "NA", element-2 cells empty', () => {
    const recce: RepRecce = {
      ...fullRecce(),
      id: 'recU', installation: null,
      posms: [
        { id: 'u1', slotNo: 1, posmType: { name: 'Shelf Strip', measurement: 'UNIT' }, dimensions: null, photo: { key: 'uk1' } },
      ],
    };
    const { cells } = buildRecceRow(fullSite({ recces: [recce] }), recce);
    expect(cells.el1Type).toEqual({ t: 'text', v: 'Shelf Strip' });
    expect(cells.el1Dims).toEqual({ t: 'text', v: 'NA' });
    expect(cells.el1TotalDimm).toEqual({ t: 'text', v: '1' });
    // No geo on the photo → blank date + lat-long + variation; id present.
    expect(cells.el1RecceDate).toEqual({ t: 'text', v: fmtDateTime(recce.capturedAt) });
    expect(cells.el1RecceLatLong).toEqual({ t: 'text', v: '' });
    expect(cells.el1RecceVar).toEqual({ t: 'text', v: '' });
    // Not installed → install cells empty, status "Not installed".
    expect(cells.installStatus).toEqual({ t: 'status', v: 'Not installed', tone: 'pending' });
    for (const k of ['el2Type', 'el2Dims', 'el2TotalDimm', 'el2RecceImage', 'installDoneBy', 'el1InstallImage', 'directInstall']) {
      expect(cells[k]).toEqual({ t: 'empty' });
    }
  });

  it('a REJECTED recce (not yet installed): status Rejected, Remarks carries the reason, no approver stamps', () => {
    const recce: RepRecce = {
      ...fullRecce(),
      status: 'REJECTED', hoReviewStatus: 'NONE',
      rejectionReasonCode: 'POSM_NOT_VISIBLE',
      approvedBy: null, hoReviewedBy: null, reviewedAt: null, hoReviewedAt: null,
      installation: null,
    };
    const { cells } = buildRecceRow(fullSite({ recces: [recce] }), recce);
    expect(cells.recceStatus).toEqual({ t: 'status', v: 'Rejected', tone: 'rejected' });
    expect(cells.remarks).toEqual({ t: 'text', v: 'Recce: POSM not visible' });
    expect(cells.asmApprovedBy).toEqual({ t: 'empty' });
    expect(cells.hoApprovalBy).toEqual({ t: 'empty' });
    expect(cells.auditStatus).toEqual({ t: 'empty' });
  });

  it('FIX 5: after a reclassify, "Element N Recce" shows originalElementName and differs from the live "Element N Audited"', () => {
    const site = fullSite();
    // Slot 1 was reclassified: posmType.name is now the corrected/audited type, originalElementName
    // holds what the rep originally recced.
    site.recces[0].posms[0] = {
      ...site.recces[0].posms[0],
      originalElementName: 'Standard Board',
      posmType: { name: 'Glow Sign Board', measurement: 'DIMENSION' },
    };
    const { cells } = buildRecceRow(site, site.recces[0]);
    expect(cells.el1Type).toEqual({ t: 'text', v: 'Standard Board' }); // original (as recced)
    expect(cells.el1Audited).toEqual({ t: 'text', v: 'Glow Sign Board' }); // live (as audited)
    expect(cells.el1Type).not.toEqual(cells.el1Audited);
  });

  it('a MANUAL recce reads Source "Manual" and Recce Status "In-process" while HO-pending', () => {
    const recce: RepRecce = {
      ...fullRecce(),
      id: 'recM', recceMode: 'MANUAL', status: 'SUBMITTED', hoReviewStatus: 'PENDING',
      approvedBy: null, reviewedAt: null, hoReviewedBy: null, hoReviewedAt: null, installation: null,
    };
    const { cells } = buildRecceRow(fullSite({ recces: [recce] }), recce);
    expect(cells.source).toEqual({ t: 'text', v: 'Manual' });
    expect(cells.recceStatus).toEqual({ t: 'status', v: 'In-process', tone: 'pending' });
  });
});

// ── Row-level filters (unchanged behaviour) ──────────────────────────────────────────────────

describe('buildOutletExecutionRows — onlyRecceIds record-strict filter', () => {
  it('keeps only rows whose recce id is in the filter', () => {
    const site = fullSite({ recces: [fullRecce(), { ...fullRecce(), id: 'recB' }] });
    expect(buildOutletExecutionRows(site, 'recce', new Set(['recB'])).map((r) => r.id)).toEqual(['recB']);
  });
  it('a site with recces but none matching → no row; a no-recce outlet → no row when filtering', () => {
    expect(buildOutletExecutionRows(fullSite(), 'recce', new Set(['other']))).toHaveLength(0);
    expect(buildOutletExecutionRows(fullSite({ recces: [] }), 'recce', new Set(['x']))).toHaveLength(0);
    expect(buildOutletExecutionRows(fullSite({ recces: [] }), 'all')).toHaveLength(1);
  });
});

describe('buildOutletExecutionRows — installed-mode row filter (only recces WITH an installation)', () => {
  it('installed mode drops recces that have no installation', () => {
    const withInstall = fullRecce();
    const noInstall: RepRecce = { ...fullRecce(), id: 'recNoInstall', installation: null };
    const site = fullSite({ recces: [withInstall, noInstall] });
    expect(buildOutletExecutionRows(site, 'installed').map((r) => r.id)).toEqual(['recA']);
  });
  it('an outlet with no installed recce → zero rows installed, one row recce', () => {
    const noInstall: RepRecce = { ...fullRecce(), id: 'recNoInstall', installation: null };
    const site = fullSite({ recces: [noInstall] });
    expect(buildOutletExecutionRows(site, 'installed')).toHaveLength(0);
    expect(buildOutletExecutionRows(site, 'recce')).toHaveLength(1);
  });
});

describe('buildOutletExecutionRows — All | Recce | Installed toggle', () => {
  it('default mode is `all`: a no-recce outlet yields exactly one "Not started" row', () => {
    const rows = buildOutletExecutionRows(fullSite({ recces: [] }));
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('site-siteA');
    expect(rows[0].cells.recceStatus).toEqual({ t: 'status', v: 'Not started', tone: 'neutral' });
    expect(buildOutletExecutionRows(fullSite({ recces: [] }), 'all')).toHaveLength(1);
  });
  it('`recce`: a no-recce outlet yields NO row (no "Not started" rows)', () => {
    expect(buildOutletExecutionRows(fullSite({ recces: [] }), 'recce')).toHaveLength(0);
  });
  it('`recce` keeps every actual recce (installed or not); `all` lists the same recces', () => {
    const noInstall: RepRecce = { ...fullRecce(), id: 'recNoInstall', installation: null };
    const site = fullSite({ recces: [fullRecce(), noInstall] });
    const ids = (m: 'all' | 'recce' | 'installed') => buildOutletExecutionRows(site, m).map((r) => r.id).sort();
    expect(ids('all')).toEqual(['recA', 'recNoInstall']);
    expect(ids('recce')).toEqual(['recA', 'recNoInstall']);
    expect(ids('installed')).toEqual(['recA']);
  });
  it('`all` + onlyRecceIds stays record-strict (no "Not started" row)', () => {
    expect(buildOutletExecutionRows(fullSite({ recces: [] }), 'all', new Set(['x']))).toHaveLength(0);
  });
});

describe('buildOutletExecutionRows — mixed outlet (1 app + 2 manual → 3 rows, ordered)', () => {
  const manualRecce = (id: string, receivedAt: Date, posmName: string): RepRecce => ({
    ...fullRecce(),
    id, recceMode: 'MANUAL', status: 'APPROVED', hoReviewStatus: 'APPROVED',
    capturedAt: receivedAt, receivedAt, installation: null,
    posms: [{ id: `${id}-p1`, slotNo: 1, posmType: { name: posmName, measurement: 'DIMENSION' }, dimensions: { width: 3, height: 3, unit: 'ft' }, photo: { key: `${id}k` } }],
  });

  it('orders APP first then MANUAL oldest-first, each with its own element', () => {
    const site = fullSite({
      code: 'M9', name: 'Multi Outlet',
      recces: [manualRecce('recMnew', daysAgo(1), 'Wobbler'), fullRecce(), manualRecce('recMold', daysAgo(5), 'Shelf Strip')],
    });
    const rows = buildOutletExecutionRows(site);
    expect(rows.map((r) => r.id)).toEqual(['recA', 'recMold', 'recMnew']);
    expect(rows.map((r) => (r.cells.source as { v: string }).v)).toEqual(['App', 'Manual', 'Manual']);
    expect(rows.map((r) => (r.cells.el1Type as { v: string }).v)).toEqual(['Standard Board', 'Shelf Strip', 'Wobbler']);
    for (const r of rows) expect(r.outletCode).toBe('M9');
  });
});

// Keep a direct `Cell` reference so the type import is exercised.
const _sampleCell: Cell = { t: 'empty' };
void _sampleCell;

// ── Row sort keys (click-to-sort on every non-photo column, 2026-11-23) ──────────────────────────
describe('row sort keys — cellSortValue / compareSortValues / sort-key mode', () => {
  it('sort-key mode (onlyColumn) builds the SAME cell as the full row for every sortable column', () => {
    const site = fullSite();
    const full = buildOutletExecutionRows(site, 'all')[0];
    for (const k of REPORT_SORT_KEYS) {
      const trimmed = buildOutletExecutionRows(site, 'all', undefined, k)[0];
      expect([k, trimmed.cells[k]]).toEqual([k, full.cells[k]]);
      expect(trimmed.id).toBe(full.id);
    }
  });

  it('date cells → a sortable IST YYYYMMDDHHmm number (real date order, not the DD-MM string)', () => {
    expect(sortKindFor('el1RecceDate')).toBe('date');
    expect(sortKindFor('outletUploadDate')).toBe('date');
    const a = cellSortValue({ t: 'text', v: '30-08-2026 23:59' }, 'date');
    const b = cellSortValue({ t: 'text', v: '02-09-2026 00:01' }, 'date');
    expect(a).toBe(202608302359);
    expect(compareSortValues(a, b, 'asc')).toBeLessThan(0);
    expect(cellSortValue({ t: 'text', v: '01-08-2026' }, 'date')).toBe(202608010000);
    expect(cellSortValue({ t: 'text', v: fmtDateTime(new Date('2026-08-28T02:30:00Z')) }, 'date')).toBe(202608280800);
  });

  it('number cells parse "3.2 m" / "12.5" / "19.240000"; text keeps the shown label; empty/blank → null', () => {
    expect(sortKindFor('el1InstallVar')).toBe('number');
    expect(cellSortValue({ t: 'text', v: '3.2 m' }, 'number')).toBe(3.2);
    expect(cellSortValue({ t: 'text', v: '12.5' }, 'number')).toBe(12.5);
    expect(sortKindFor('recceStatus')).toBe('text');
    expect(cellSortValue({ t: 'status', v: 'Not started', tone: 'neutral' }, 'text')).toBe('Not started');
    expect(cellSortValue({ t: 'empty' }, 'text')).toBeNull();
    expect(cellSortValue({ t: 'text', v: '  ' }, 'text')).toBeNull();
    expect(cellSortValue(undefined, 'date')).toBeNull();
    expect(cellSortValue({ t: 'text', v: 'n/a' }, 'number')).toBeNull();
  });

  it('blanks sort LAST in both directions; text is natural + case-insensitive', () => {
    const vals = ['b10', null, 'B2', 'a'];
    const sorted = (dir: 'asc' | 'desc') => [...vals].sort((x, y) => compareSortValues(x, y, dir));
    expect(sorted('asc')).toEqual(['a', 'B2', 'b10', null]);
    expect(sorted('desc')).toEqual(['b10', 'B2', 'a', null]);
    expect([3, null, 1].sort((x, y) => compareSortValues(x, y, 'desc'))).toEqual([3, 1, null]);
  });
});
