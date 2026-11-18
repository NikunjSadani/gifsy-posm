import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { Hammer } from 'lucide-react';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

import { SiteSheet } from '../site-sheet';
import type { Site } from '@/lib/field/sites';

const SITE: Site = {
  id: 'site-1',
  code: 'OUT001',
  name: 'Sharma Stores',
  phone: '9999999999',
  lat: '19.07',
  lng: '72.87',
  town: 'Andheri',
  rsCode: 'RS1',
  rsName: null,
  beatName: null,
  pincode: null,
  vendorId: 'v1',
  asmUserId: null,
  gsbAllowed: false,
  status: 'ACTIVE',
};

beforeEach(() => push.mockClear());
afterEach(cleanup);

describe('SiteSheet — recce (default action, unchanged)', () => {
  it('renders details, Directions deep-link and "Start recce" → /field/recce/:siteId', () => {
    render(<SiteSheet site={SITE} onClose={() => {}} />);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('Sharma Stores')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /9999999999/ })).toHaveAttribute('href', 'tel:9999999999');
    expect(screen.getByRole('link', { name: /Directions/ })).toHaveAttribute(
      'href',
      'https://www.google.com/maps/dir/?api=1&destination=19.07,72.87',
    );
    fireEvent.click(screen.getByRole('button', { name: /Start recce/ }));
    expect(push).toHaveBeenCalledWith('/field/recce/site-1');
  });

  it('no geotag → Directions replaced by a disabled "No location" button', () => {
    render(<SiteSheet site={{ ...SITE, lat: null, lng: null }} onClose={() => {}} />);
    expect(screen.queryByRole('link', { name: /Directions/ })).toBeNull();
    expect(screen.getByRole('button', { name: /No location/ })).toBeDisabled();
  });

  it('Escape, the scrim and the X all close it', () => {
    const onClose = vi.fn();
    render(<SiteSheet site={SITE} onClose={onClose} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    const closers = screen.getAllByRole('button', { name: 'Close' });
    expect(closers).toHaveLength(2);
    closers.forEach((b) => fireEvent.click(b));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('renders nothing with no site', () => {
    const { container } = render(<SiteSheet site={null} onClose={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('SiteSheet — install action override', () => {
  const LITE = { id: 'site-2', code: 'MAN-abc123', name: 'Walk-in Shop', town: null, lat: 19.1, lng: 72.9 };

  it('shows "Start installation" (no "Start recce") routed to the given href; light outlet (no status/phone) renders', () => {
    render(
      <SiteSheet
        site={LITE}
        onClose={() => {}}
        badge={<span>Ready to install</span>}
        action={{ label: 'Start installation', href: '/field/install/r-9', icon: Hammer }}
      />,
    );
    expect(screen.queryByRole('button', { name: /Start recce/ })).toBeNull();
    expect(screen.getByText('Ready to install')).toBeInTheDocument();
    expect(screen.queryByText('Active')).toBeNull();
    expect(screen.getByText('Town not recorded')).toBeInTheDocument();
    // A provisional (MAN-) outlet code shows via the shared <OutletCode> pill, not the raw code.
    expect(screen.getByTestId('outlet-code-provisional')).toBeInTheDocument();
    expect(screen.queryByText('MAN-abc123')).toBeNull();
    expect(screen.getByRole('link', { name: /Directions/ })).toHaveAttribute(
      'href',
      'https://www.google.com/maps/dir/?api=1&destination=19.1,72.9',
    );
    fireEvent.click(screen.getByRole('button', { name: /Start installation/ }));
    expect(push).toHaveBeenCalledWith('/field/install/r-9');
  });

  it('install sheet with no geotag → disabled "No location"', () => {
    render(
      <SiteSheet
        site={{ ...LITE, lat: null, lng: null }}
        onClose={() => {}}
        action={{ label: 'Start installation', href: '/field/install/r-9', icon: Hammer }}
      />,
    );
    expect(screen.queryByRole('link', { name: /Directions/ })).toBeNull();
    expect(screen.getByRole('button', { name: /No location/ })).toBeDisabled();
  });
});
