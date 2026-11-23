import { describe, it, expect } from 'vitest';
import {
  groupOutletColumns,
  flatColumns,
  displayOrder,
  GROUP_LABELS,
} from '../outlet-columns';
import type { Column, ColumnGroup } from '../outlet-execution';

/** The curated server column set (mirrors the BE contract). The audit-trail columns are
 *  `excelOnly` — present in the payload for the .xlsx export, omitted from the on-screen table. */
const SPEC_COLUMNS: Column[] = [
  { key: 'outletCode', label: 'Outlet Code', group: 'outlet', pinned: true },
  { key: 'outletName', label: 'Outlet Name', group: 'outlet', pinned: true },
  { key: 'town', label: 'Town', group: 'location' },
  { key: 'state', label: 'State', group: 'location' },
  { key: 'rs', label: 'RS Code', group: 'location' },
  { key: 'outletType', label: 'Outlet Type', group: 'profile' },
  { key: 'source', label: 'Source', group: 'profile' },
  { key: 'recceDate', label: 'Recce Date', group: 'profile' },
  { key: 'promoter', label: 'Promoter', group: 'profile' },
  { key: 'el1Type', label: 'Type', group: 'element1' },
  { key: 'el1Dims', label: 'Dimensions', group: 'element1' },
  { key: 'el1RecceStatus', label: 'Recce Status', group: 'element1' },
  { key: 'el1Photo', label: 'Photo', group: 'element1' },
  { key: 'el2Type', label: 'Type', group: 'element2' },
  { key: 'el2Dims', label: 'Dimensions', group: 'element2' },
  { key: 'el2RecceStatus', label: 'Recce Status', group: 'element2' },
  { key: 'el2Photo', label: 'Photo', group: 'element2' },
  { key: 'recceStatus', label: 'Recce Status', group: 'overall' },
  { key: 'asmApprover', label: 'ASM Approver', group: 'audit', excelOnly: true },
  { key: 'asmApprovedAt', label: 'ASM Approved At', group: 'audit', excelOnly: true },
  { key: 'hoApprover', label: 'HO Approver', group: 'audit', excelOnly: true },
];

describe('groupOutletColumns (server-driven grouping)', () => {
  const groups = groupOutletColumns(SPEC_COLUMNS);

  it('emits the visible groups in canonical order, labelled', () => {
    expect(groups.map((g) => g.group)).toEqual([
      'outlet', 'location', 'profile', 'element1', 'element2', 'overall',
    ]);
    expect(groups.map((g) => g.label)).toEqual([
      GROUP_LABELS.outlet, GROUP_LABELS.location, GROUP_LABELS.profile,
      GROUP_LABELS.element1, GROUP_LABELS.element2, GROUP_LABELS.overall,
    ]);
  });

  it('drops the all-excelOnly audit group from the on-screen view', () => {
    expect(groups.find((g) => g.group === 'audit')).toBeUndefined();
    expect(displayOrder(groups)).not.toContain('asmApprover');
  });

  it('marks only the all-pinned identity group as pinned', () => {
    const outlet = groups.find((g) => g.group === 'outlet')!;
    expect(outlet.pinned).toBe(true);
    expect(outlet.columns.map((c) => c.key)).toEqual(['outletCode', 'outletName']);
    expect(groups.filter((g) => g.group !== 'outlet').every((g) => !g.pinned)).toBe(true);
  });

  it('preserves the server order within a group', () => {
    const el1 = groups.find((g) => g.group === 'element1')!;
    expect(el1.columns.map((c) => c.key)).toEqual(['el1Type', 'el1Dims', 'el1RecceStatus', 'el1Photo']);
  });

  it('keeps every visible column exactly once (nothing dropped/duplicated)', () => {
    const flat = displayOrder(groups);
    const visibleKeys = SPEC_COLUMNS.filter((c) => !c.excelOnly).map((c) => c.key);
    expect([...flat].sort()).toEqual([...visibleKeys].sort());
    expect(new Set(flat).size).toBe(flat.length);
  });

  it('keeps an unknown/future group — appended after the known ones, never dropped', () => {
    const extra: Column = { key: 'future', label: 'Future', group: 'mystery' as ColumnGroup };
    const groups2 = groupOutletColumns([...SPEC_COLUMNS, extra]);
    const last = groups2[groups2.length - 1];
    expect(last.group).toBe('mystery');
    expect(last.columns.map((c) => c.key)).toEqual(['future']);
    expect(displayOrder(groups2)).toContain('future');
  });

  it('omits groups that have only excelOnly columns but keeps partially-visible ones', () => {
    const mixed: Column[] = [
      { key: 'a', label: 'A', group: 'overall' },
      { key: 'b', label: 'B', group: 'overall', excelOnly: true },
    ];
    const g = groupOutletColumns(mixed);
    const overall = g.find((x) => x.group === 'overall')!;
    expect(overall.columns.map((c) => c.key)).toEqual(['a']);
  });
});

describe('groupOutletColumns — installed variant (the `install` group)', () => {
  const INSTALLED_COLUMNS: Column[] = [
    ...SPEC_COLUMNS.filter((c) => c.group !== 'overall' && c.group !== 'audit'),
    { key: 'el1InstallStatus', label: 'Element 1 Install', group: 'install' },
    { key: 'el1InstallPhoto', label: 'Element 1 Install Image', group: 'install' },
    { key: 'installDate', label: 'Install Date', group: 'install' },
    { key: 'auditStatus', label: 'Audit Status', group: 'install' },
    { key: 'recceStatus', label: 'Recce Status', group: 'overall' },
    { key: 'installAuditedBy', label: 'Install Audited By', group: 'audit', excelOnly: true },
  ];

  it('places the install group between element2 and overall, labelled "Installation"', () => {
    const groups = groupOutletColumns(INSTALLED_COLUMNS);
    expect(groups.map((g) => g.group)).toEqual([
      'outlet', 'location', 'profile', 'element1', 'element2', 'install', 'overall',
    ]);
    expect(groups.find((g) => g.group === 'install')!.label).toBe(GROUP_LABELS.install);
    expect(GROUP_LABELS.install).toBe('Installation');
  });

  it('renders the install columns in server order and never pins them', () => {
    const groups = groupOutletColumns(INSTALLED_COLUMNS);
    const install = groups.find((g) => g.group === 'install')!;
    expect(install.columns.map((c) => c.key)).toEqual(['el1InstallStatus', 'el1InstallPhoto', 'installDate', 'auditStatus']);
    expect(install.pinned).toBe(false);
    // The excel-only install audit column stays out of the on-screen view.
    expect(displayOrder(groups)).not.toContain('installAuditedBy');
  });
});

describe('groupOutletColumns — SCREEN-ONLY lead order (photos, then Outlet Code + Name; 2026-11-23)', () => {
  /** The real server contract's shape (CURATED_COLUMNS excerpt, in server/xlsx order; nothing pinned). */
  const REAL: Column[] = [
    { key: 'region', label: 'Region', group: 'outlet' },
    { key: 'state', label: 'State', group: 'outlet' },
    { key: 'outletCode', label: 'Outlet Code', group: 'outlet' },
    { key: 'outletName', label: 'Outlet Name', group: 'outlet' },
    { key: 'beatName', label: 'Beat Name', group: 'outlet' },
    { key: 'outletStatus', label: 'Outlet Status', group: 'location' },
    { key: 'source', label: 'Source', group: 'profile' },
    { key: 'recceStatus', label: 'Recce Status', group: 'profile' },
    { key: 'recceDoneBy', label: 'Recce Done By', group: 'profile' },
    { key: 'el1Type', label: 'Element 1 Recce', group: 'element1' },
    { key: 'el2Type', label: 'Element 2 Recce', group: 'element2' },
    { key: 'installStatus', label: 'Installation Status', group: 'install' },
    { key: 'installDoneBy', label: 'Installation Done By', group: 'install' },
    { key: 'asmApprovedBy', label: 'ASM Approved By', group: 'audit' },
    { key: 'remarks', label: 'Remarks', group: 'overall' },
    { key: 'el1RecceImage', label: 'Element 1 Recce Image', group: 'element1' },
    { key: 'el2RecceImage', label: 'Element 2 Recce Image', group: 'element2' },
    { key: 'el1InstallImage', label: 'Element 1 Install Image', group: 'install' },
    { key: 'el2InstallImage', label: 'Element 2 Install Image', group: 'install' },
  ];
  const serverOrder = REAL.map((c) => c.key);
  const groups = groupOutletColumns(REAL);
  const order = displayOrder(groups);

  it('leads with the 4 photos (E1 recce, E1 install, E2 recce, E2 install), then Outlet Code, Outlet Name', () => {
    expect(order.slice(0, 6)).toEqual([
      'el1RecceImage', 'el1InstallImage', 'el2RecceImage', 'el2InstallImage', 'outletCode', 'outletName',
    ]);
  });

  it('every remaining column keeps its existing (group-ordered, server-within-group) order', () => {
    expect(order.slice(6)).toEqual([
      'region', 'state', 'beatName', 'outletStatus', 'source', 'recceStatus', 'recceDoneBy',
      'el1Type', 'el2Type', 'installStatus', 'installDoneBy', 'remarks', 'asmApprovedBy',
    ]);
    expect([...order].sort()).toEqual([...serverOrder].sort()); // nothing dropped / duplicated
  });

  it('the grouped header stays contiguous: a leading "Photos" group, then "Outlet" opening with code + name', () => {
    expect(groups.map((g) => g.label)).toEqual([
      'Photos', 'Outlet', 'Location', 'Profile', 'Element 1', 'Element 2', 'Installation', 'Overall', 'Audit trail',
    ]);
    expect(groups[0].columns.map((c) => c.key)).toEqual(['el1RecceImage', 'el1InstallImage', 'el2RecceImage', 'el2InstallImage']);
    expect(groups[1].columns.map((c) => c.key)).toEqual(['outletCode', 'outletName', 'region', 'state', 'beatName']);
    // Each group label appears exactly once (no split group).
    expect(new Set(groups.map((g) => g.group)).size).toBe(groups.length);
    // Group boundaries: the first Outlet column after Photos starts a new group.
    const flat = flatColumns(groups);
    expect(flat[0].groupStart).toBe(false);
    expect(flat[4].column.key).toBe('outletCode');
    expect(flat[4].groupStart).toBe(true);
    expect(flat.every((c) => c.pinIndex === -1)).toBe(true); // the real contract pins nothing
  });

  it('is display-only: the input (the xlsx/server order) is not mutated', () => {
    expect(REAL.map((c) => c.key)).toEqual(serverOrder);
  });

  it('with no photo columns present, no empty "Photos" group is emitted', () => {
    const g = groupOutletColumns(REAL.filter((c) => !c.key.endsWith('Image')));
    expect(g[0].group).toBe('outlet');
    expect(g.find((x) => x.group === 'photos')).toBeUndefined();
  });
});

describe('flatColumns', () => {
  const flat = flatColumns(groupOutletColumns(SPEC_COLUMNS));

  it('assigns a 0-based pinIndex to pinned columns and -1 to the rest', () => {
    expect(flat.find((c) => c.column.key === 'outletCode')!.pinIndex).toBe(0);
    expect(flat.find((c) => c.column.key === 'outletName')!.pinIndex).toBe(1);
    expect(flat.find((c) => c.column.key === 'town')!.pinIndex).toBe(-1);
  });

  it('flags the first column of each non-first group as a group boundary', () => {
    expect(flat.find((c) => c.column.key === 'outletCode')!.groupStart).toBe(false); // first group
    expect(flat.find((c) => c.column.key === 'town')!.groupStart).toBe(true); // location starts
    expect(flat.find((c) => c.column.key === 'state')!.groupStart).toBe(false); // mid-group
    expect(flat.find((c) => c.column.key === 'el1Type')!.groupStart).toBe(true); // element1 starts
  });
});
