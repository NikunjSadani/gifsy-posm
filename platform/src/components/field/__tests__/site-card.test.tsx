import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { SiteCard } from '../site-card';
import type { Site } from '@/lib/field/sites';

afterEach(cleanup);

const site: Site = {
  id: 's1', code: 'S1', name: 'Outlet 1', phone: null, lat: null, lng: null, town: 'Town',
  rsCode: null, rsName: null, beatName: null, pincode: null, vendorId: null, asmUserId: null,
  gsbAllowed: true, status: 'ACTIVE',
};

describe('SiteCard — D6 badge', () => {
  it('a closed APP flow shows a short "ASM rejected (final)" chip with the full text as aria-label', () => {
    render(<SiteCard site={{ ...site, hasRejectedRecce: true, asmRejectedFinal: true }} onClick={() => {}} />);
    const chip = screen.getByText('ASM rejected (final)');
    expect(chip).toHaveAttribute('aria-label', 'App recce rejected by ASM (final)');
    expect(chip.parentElement?.className).toContain('flex-wrap');
    expect(screen.queryByText('Sent back')).toBeNull();
  });

  it('an HO-rejected (re-capturable) outlet keeps "Sent back"', () => {
    render(<SiteCard site={{ ...site, hasRejectedRecce: true }} onClick={() => {}} />);
    expect(screen.getByText('Sent back')).toBeInTheDocument();
  });
});
