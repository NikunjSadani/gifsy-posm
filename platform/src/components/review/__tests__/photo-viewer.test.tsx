import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { PhotoViewer } from '../photo-viewer';

afterEach(cleanup);

const posm = {
  id: 'p1',
  slotNo: 1,
  posmType: { id: 't1', code: 'GLOW', name: 'Glow' },
  dimensions: null,
  photo: { key: 'k1', viewPath: '/v1/media/view?key=k1', geo: null },
  markup: null,
  qualityFlags: null,
};

describe('PhotoViewer (recce detail) — full-size images, never the thumbnail variant', () => {
  it('the detail tile and the enlarged lightbox both request the FULL image', () => {
    render(<PhotoViewer posms={[posm] as never} />);
    const tile = screen.getByRole('img', { name: 'Element slot 1 — Glow' });
    expect(tile.getAttribute('src')).toBe('/api/media/view?key=k1');

    fireEvent.click(screen.getByRole('button', { name: /Enlarge photo — slot 1/ }));
    const big = screen.getByAltText('Element photo (enlarged)');
    expect(big.getAttribute('src')).toBe('/api/media/view?key=k1');
    expect(big.getAttribute('src')).not.toContain('size=');
  });
});
