import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import { DistancePill, FarthestFromRecce } from '../distance-pill';
import { BeforeAfter } from '../before-after';
import type { CompareRow } from '@/lib/audit/api';

afterEach(cleanup);

const row = (distanceFromRecce: number | null): CompareRow =>
  ({
    installPosmId: 'ip1',
    reccePosmId: 'rp1',
    slotNo: 1,
    posmType: { id: 'pt1', code: 'BOARD', name: 'Board' },
    proposedPosmType: null,
    dimensions: null,
    reccePhoto: null,
    installPhoto: null,
    recceMarkup: null,
    installGeo: { lat: null, lng: null },
    geoFenceOk: true,
    distanceFromRecce,
    beforeAfterDiffOk: true,
    qualityFlags: null,
  }) as unknown as CompareRow;

describe('DistancePill — colour + icon by the tenant geofence radius R', () => {
  it('≤ R → green, "N m from recce", no warning icon', () => {
    render(<DistancePill meters={40} fenceRadiusMeters={50} />);
    const pill = screen.getByTestId('distance-pill');
    expect(pill).toHaveTextContent('40 m from recce');
    expect(pill.className).toContain('green');
    expect(pill).toHaveAttribute('data-band', 'near');
    expect(within(pill).queryByLabelText(/far from recce/i)).toBeNull();
  });

  it('≤ 2R → amber', () => {
    render(<DistancePill meters={90} fenceRadiusMeters={50} />);
    const pill = screen.getByTestId('distance-pill');
    expect(pill.className).toContain('amber');
    expect(pill).toHaveAttribute('data-band', 'warn');
    expect(pill).toHaveTextContent('90 m from recce');
  });

  it('> 2R → red with a warning icon + accessible "far from recce" label (not colour alone)', () => {
    render(<DistancePill meters={340} fenceRadiusMeters={50} />);
    const pill = screen.getByTestId('distance-pill');
    expect(pill.className).toContain('red');
    expect(pill).toHaveAttribute('data-band', 'far');
    expect(pill).toHaveAccessibleName(/far from recce/i);
    expect(pill.querySelector('svg.lucide-triangle-alert, svg.lucide-alert-triangle')).not.toBeNull();
  });

  it('null distance → neutral grey "Distance unknown"', () => {
    render(<DistancePill meters={null} fenceRadiusMeters={50} />);
    const pill = screen.getByTestId('distance-pill');
    expect(pill).toHaveTextContent('Distance unknown');
    expect(pill.className).toContain('gray');
    expect(pill).toHaveAttribute('data-band', 'unknown');
  });

  it('no radius supplied → colours by the 100 m default', () => {
    render(<DistancePill meters={150} />);
    expect(screen.getByTestId('distance-pill')).toHaveAttribute('data-band', 'warn');
  });
});

describe('FarthestFromRecce — page-top summary of the worst element', () => {
  it('shows the MAX distance across elements, coloured by its band', () => {
    render(<FarthestFromRecce rows={[row(12), row(340), row(null)]} fenceRadiusMeters={50} />);
    const line = screen.getByTestId('farthest-from-recce');
    expect(line).toHaveTextContent('Farthest from recce: 340 m');
    expect(line).toHaveAttribute('data-band', 'far');
  });

  it('some unknown → appends "· N unknown" and never shows green', () => {
    render(<FarthestFromRecce rows={[row(12), row(null), row(null)]} fenceRadiusMeters={50} />);
    const line = screen.getByTestId('farthest-from-recce');
    expect(line).toHaveTextContent('Farthest from recce: 12 m · 2 unknown');
    expect(line).not.toHaveAttribute('data-band', 'near');
    expect(line.className).not.toContain('green');
  });

  it('all known and within R → green, no "unknown" suffix', () => {
    render(<FarthestFromRecce rows={[row(12), row(100.4)]} fenceRadiusMeters={100} />);
    const line = screen.getByTestId('farthest-from-recce');
    expect(line).toHaveTextContent('Farthest from recce: 100 m');
    expect(line).not.toHaveTextContent('unknown');
    expect(line).toHaveAttribute('data-band', 'near');
  });

  it('all unknown → "Distance unknown" (neutral)', () => {
    render(<FarthestFromRecce rows={[row(null)]} fenceRadiusMeters={50} />);
    const line = screen.getByTestId('farthest-from-recce');
    expect(line).toHaveTextContent('Distance unknown');
    expect(line).toHaveAttribute('data-band', 'unknown');
  });
});

describe('BeforeAfter — the distance pill sits in the element card HEADER', () => {
  it('renders the pill in the header (with the geo badge) and not in the bottom strip', () => {
    render(<BeforeAfter row={row(90)} index={1} fenceRadiusMeters={50} />);
    const header = screen.getByTestId('element-header');
    const pill = within(header).getByTestId('distance-pill');
    expect(pill).toHaveTextContent('90 m from recce');
    expect(within(header).getByText('Inside geo-fence')).toBeInTheDocument();
    // The old small grey duplicate in the integrity strip is gone.
    expect(screen.queryByText(/Recce → install distance/)).toBeNull();
    expect(screen.getAllByTestId('distance-pill')).toHaveLength(1);
  });
});
