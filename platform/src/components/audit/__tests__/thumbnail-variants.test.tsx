import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import { InstallRow } from '../install-row';
import { BeforeAfter } from '../before-after';

afterEach(cleanup);

const media = (key: string) => ({ key, viewPath: `/v1/media/view?key=${key}`, geo: null });
const compare = (id: string) => ({
  installPosmId: `i-${id}`,
  reccePosmId: `r-${id}`,
  slotNo: 1,
  posmType: { id: 't1', code: 'STD', name: `Standee ${id}` },
  proposedPosmType: null,
  dimensions: null,
  reccePhoto: media(`recce-${id}`),
  installPhoto: media(`install-${id}`),
  recceMarkup: { version: 1, shapes: [{ type: 'rect', x: 0.1, y: 0.1, w: 0.2, h: 0.2 }] },
  installGeo: { lat: null, lng: null },
  geoFenceOk: true,
  distanceFromRecce: null,
  beforeAfterDiffOk: true,
  qualityFlags: null,
});

describe('Auditor queue InstallRow — thumbnails', () => {
  it('each 64px install thumbnail requests the size=thumb variant (lazy, async)', () => {
    const item = {
      id: 'inst1',
      status: 'SUBMITTED',
      reclassifyStatus: 'NONE',
      version: 1,
      site: { id: 's1', code: 'KW-1', name: 'Outlet', town: null, lat: null, lng: null },
      submittedBy: { id: 'u', name: 'Vendor' },
      receivedAt: new Date().toISOString(),
      compare: [compare('a'), compare('b'), compare('c'), compare('d')],
    };
    const { container } = render(<InstallRow item={item as never} />);
    const imgs = Array.from(container.querySelectorAll('img'));
    expect(imgs.map((i) => i.getAttribute('src'))).toEqual([
      '/api/media/view?key=install-a&size=thumb',
      '/api/media/view?key=install-b&size=thumb',
      '/api/media/view?key=install-c&size=thumb',
    ]);
    imgs.forEach((i) => {
      expect(i).toHaveAttribute('loading', 'lazy');
      expect(i).toHaveAttribute('decoding', 'async');
    });
  });
});

describe('Auditor BeforeAfter compare view — full images', () => {
  it('renders both the recce (with markup) and install photos at FULL size, and enlarges the full URL', () => {
    const onEnlarge = vi.fn();
    render(<BeforeAfter row={compare('a') as never} index={1} onEnlarge={onEnlarge} />);
    const before = screen.getByRole('img', { name: 'Recce photo for Standee a' });
    const after = screen.getByRole('img', { name: 'Installation photo for Standee a' });
    expect(before.getAttribute('src')).toBe('/api/media/view?key=recce-a');
    expect(after.getAttribute('src')).toBe('/api/media/view?key=install-a');

    fireEvent.load(before);
    fireEvent.click(screen.getByRole('button', { name: 'Enlarge Recce photo for Standee a' }));
    expect(onEnlarge.mock.calls[0][0]).toBe('/api/media/view?key=recce-a');
  });
});
