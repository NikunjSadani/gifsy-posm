import { describe, it, expect } from 'vitest';
import {
  NEARBY_STAGE_PIN_COLOR,
  nearbyLegend,
  nearbyPinColor,
  nearbyPinIcon,
  nearbySiteStage,
  SELECTED_PIN_OUTLINE,
} from '@/lib/field/nearby-pins';
import { RECCE_TODO_PIN_COLOR, READY_INSTALL_PIN_COLOR, type NearbyStage } from '@/lib/field/sites';

const STAGES: NearbyStage[] = ['RECCE_PENDING', 'IN_REVIEW', 'INSTALLATION_PENDING', 'INSTALLED'];

describe('nearby pins — All tab = execution stage colours', () => {
  it('each stage has its own colour on the All tab', () => {
    expect(nearbyPinColor('all', { stage: 'RECCE_PENDING' })).toBe('#f59e0b');
    expect(nearbyPinColor('all', { stage: 'IN_REVIEW' })).toBe('#9333ea');
    expect(nearbyPinColor('all', { stage: 'INSTALLATION_PENDING' })).toBe('#15803d');
    expect(nearbyPinColor('all', { stage: 'INSTALLED' })).toBe('#0f172a');
    expect(new Set(STAGES.map((s) => NEARBY_STAGE_PIN_COLOR[s])).size).toBe(4);
  });

  it('the Recce-to-do / Install tabs keep their category colour whatever the stage', () => {
    for (const stage of STAGES) {
      expect(nearbyPinColor('recce', { stage })).toBe(RECCE_TODO_PIN_COLOR);
      expect(nearbyPinColor('install', { stage })).toBe(READY_INSTALL_PIN_COLOR);
    }
    expect(RECCE_TODO_PIN_COLOR).toBe('#d97706');
    expect(READY_INSTALL_PIN_COLOR).toBe('#16a34a');
  });

  it('a row without a (known) stage (older API) derives one from its work flags — never an unlabeled gray', () => {
    const noStage = undefined as unknown as NearbyStage;
    expect(nearbySiteStage({ stage: noStage, readyToInstall: true, recceToDo: false })).toBe('INSTALLATION_PENDING');
    expect(nearbySiteStage({ stage: noStage, readyToInstall: true, recceToDo: true })).toBe('INSTALLATION_PENDING');
    expect(nearbySiteStage({ stage: noStage, readyToInstall: false, recceToDo: true })).toBe('RECCE_PENDING');
    expect(nearbySiteStage({ stage: noStage, readyToInstall: false, recceToDo: false })).toBe('RECCE_PENDING');
    expect(nearbySiteStage({})).toBe('RECCE_PENDING');
    expect(nearbySiteStage({ stage: 'BOGUS' as unknown as NearbyStage, readyToInstall: true })).toBe('INSTALLATION_PENDING');
    // A known stage always wins over the flags.
    expect(nearbySiteStage({ stage: 'INSTALLED', readyToInstall: true })).toBe('INSTALLED');

    expect(nearbyPinColor('all', { stage: noStage, readyToInstall: true })).toBe(NEARBY_STAGE_PIN_COLOR.INSTALLATION_PENDING);
    expect(nearbyPinColor('all', { stage: noStage, recceToDo: true })).toBe(NEARBY_STAGE_PIN_COLOR.RECCE_PENDING);
    // Every derived colour is one the All legend names.
    const legendColors = nearbyLegend('all').map((l) => l.color);
    expect(legendColors).toContain(nearbyPinColor('all', { stage: noStage }));
    expect(nearbyPinColor('all', { stage: noStage })).not.toBe('#9ca3af');
  });

  it('legend: All = the 4 stages in order; category tabs = one entry', () => {
    expect(nearbyLegend('all').map((l) => l.label)).toEqual(['Recce pending', 'In review', 'Installation pending', 'Installed']);
    expect(nearbyLegend('all').map((l) => l.color)).toEqual(STAGES.map((s) => NEARBY_STAGE_PIN_COLOR[s]));
    expect(nearbyLegend('recce')).toEqual([{ key: 'recce', label: 'Recce to do', color: RECCE_TODO_PIN_COLOR }]);
    expect(nearbyLegend('install')).toEqual([{ key: 'install', label: 'Ready to install', color: READY_INSTALL_PIN_COLOR }]);
    for (const f of ['all', 'recce', 'install'] as const) {
      expect(nearbyLegend(f).map((l) => l.label)).not.toContain('Selected');
    }
  });
});

describe('nearby pins — the selected pin is distinguishable without a legend colour', () => {
  it('same fill hue, but enlarged + brand-red outline + white halo', () => {
    const color = NEARBY_STAGE_PIN_COLOR.IN_REVIEW;
    const normal = nearbyPinIcon(color, false);
    const selected = nearbyPinIcon(color, true);
    expect(selected.size).toBeGreaterThan(normal.size);
    expect(normal.html).toContain(`background:${color}`);
    expect(selected.html).toContain(`background:${color}`); // keeps its stage hue (fill is never red)
    expect(selected.html).toContain(`border:3px solid ${SELECTED_PIN_OUTLINE}`);
    expect(normal.html).toContain('border:2px solid #fff');
    expect(normal.html).not.toContain(SELECTED_PIN_OUTLINE);
    expect(selected.html).toContain('0 0 0 2px #fff'); // white halo
  });

  it('the selected outline is the brand red and differs from EVERY stage fill (visible on the near-black Installed pin)', () => {
    expect(SELECTED_PIN_OUTLINE).toBe('#E3000F'); // mirrors --brand-primary in globals.css
    for (const s of STAGES) {
      expect(NEARBY_STAGE_PIN_COLOR[s].toLowerCase()).not.toBe(SELECTED_PIN_OUTLINE.toLowerCase());
    }
    const installed = nearbyPinIcon(NEARBY_STAGE_PIN_COLOR.INSTALLED, true);
    expect(installed.html).toContain(`background:${NEARBY_STAGE_PIN_COLOR.INSTALLED}`);
    expect(installed.html).toContain('border:3px solid #E3000F');
  });
});
