import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import type { RecceQueueItem } from '@/lib/review/api';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import { RecceRow } from '../recce-row';

afterEach(cleanup);

const photo = (key: string) => ({ key, viewPath: `/v1/media/view?key=${key}`, geo: null });
const posm = (id: string, slotNo: number) => ({
  id, slotNo, posmType: null, dimensions: null, photo: photo(`k-${id}`), markup: null, qualityFlags: null,
});

const ITEM: RecceQueueItem = {
  id: 'r1',
  status: 'SUBMITTED',
  version: 1,
  site: { id: 's1', code: 'KW-1', name: 'Outlet 1', town: 'Pune', lat: null, lng: null },
  submittedBy: { id: 'u1', name: 'Rep' },
  capturedAt: null,
  receivedAt: null,
  integrity: {
    geoFenceOk: true, distanceMeters: null, captureAccuracy: null, captureLat: null, captureLng: null,
    duplicatePhoto: false,
  },
  posms: [posm('p1', 1), posm('p2', 2), posm('p3', 3), posm('p4', 4)],
};

describe('RecceRow — queue thumbnails never burst-load', () => {
  // A 50-row queue × 3 thumbnails each hit /media/view (full-size + on-the-fly watermark). They must
  // be lazy (only near-viewport rows fetch) and decode off the main thread.
  it('every thumbnail is loading="lazy" + decoding="async" and at most 3 render per row', () => {
    const { container } = render(<RecceRow item={ITEM} selected={false} onToggle={() => {}} />);
    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(3);
    imgs.forEach((img) => {
      expect(img).toHaveAttribute('loading', 'lazy');
      expect(img).toHaveAttribute('decoding', 'async');
    });
  });

  // 48 px tiles must request the cached ≤400 px thumbnail variant, never the full-size stream.
  it('every thumbnail requests the size=thumb variant of its photo', () => {
    const { container } = render(<RecceRow item={ITEM} selected={false} onToggle={() => {}} />);
    const srcs = Array.from(container.querySelectorAll('img')).map((i) => i.getAttribute('src'));
    expect(srcs).toEqual([
      '/api/media/view?key=k-p1&size=thumb',
      '/api/media/view?key=k-p2&size=thumb',
      '/api/media/view?key=k-p3&size=thumb',
    ]);
  });
});

describe('RecceRow — outlet code display', () => {
  it('shows a real code as-is and names its checkbox by it', () => {
    render(<RecceRow item={ITEM} selected={false} onToggle={() => {}} />);
    expect(screen.getByText('KW-1')).toBeInTheDocument();
    expect(screen.getByLabelText('Select KW-1 for bulk approval')).toBeInTheDocument();
  });

  it('shows a provisional MAN- code as a "Provisional" pill, never the raw uuid', () => {
    const MAN = 'MAN-d966530a-d8ac-4c1e-9b1a-1234567890ab';
    render(<RecceRow item={{ ...ITEM, site: { ...ITEM.site, code: MAN } }} selected={false} onToggle={() => {}} />);
    expect(screen.getByText('Provisional')).toBeInTheDocument();
    expect(screen.queryByText(MAN)).toBeNull();
    expect(
      screen.getByLabelText('Select Outlet 1 (Provisional — Outlet ID pending) for bulk approval'),
    ).toBeInTheDocument();
  });
});
