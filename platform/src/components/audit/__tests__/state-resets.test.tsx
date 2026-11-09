import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// Lint-fix regression (react-hooks/set-state-in-effect): these "reset on prop change" resets moved
// from effects to render-time adjustment. Pin the visible behaviour: a dialog re-opens blank, and
// the lightbox / photo-viewer forget a load error once a different photo is shown.

import { Lightbox } from '../media-image';
import { RejectDialog } from '../reject-dialog';
import { UpholdDialog } from '@/components/ho-review/uphold-dialog';
import { PhotoViewer } from '@/components/review/photo-viewer';

afterEach(cleanup);

describe('UpholdDialog', () => {
  it('re-opens with an empty note', () => {
    const props = { siteLabel: 'Shop (S1)', loading: false, onSubmit: vi.fn(), onCancel: vi.fn() };
    const { rerender } = render(<UpholdDialog open {...props} />);
    const note = screen.getByPlaceholderText('Why the escalation is declined…') as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: 'stale note' } });
    expect(note.value).toBe('stale note');

    rerender(<UpholdDialog open={false} {...props} />);
    rerender(<UpholdDialog open {...props} />);
    expect((screen.getByPlaceholderText('Why the escalation is declined…') as HTMLTextAreaElement).value).toBe('');
  });
});

describe('Audit RejectDialog', () => {
  it('re-opens with no reason code and an empty note', () => {
    const props = { siteLabel: 'Shop (S1)', loading: false, onSubmit: vi.fn(), onCancel: vi.fn() };
    const { rerender, container } = render(<RejectDialog open {...props} />);
    const select = container.querySelector('select') as HTMLSelectElement;
    const firstReal = Array.from(select.options).find((o) => o.value !== '')!;
    fireEvent.change(select, { target: { value: firstReal.value } });
    const note = container.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: 'stale note' } });
    expect(select.value).toBe(firstReal.value);

    rerender(<RejectDialog open={false} {...props} />);
    rerender(<RejectDialog open {...props} />);
    expect((container.querySelector('select') as HTMLSelectElement).value).toBe('');
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');
  });
});

describe('Lightbox', () => {
  it('clears the "could not be loaded" state when a different photo is shown', () => {
    const { rerender } = render(<Lightbox src="/a.jpg" alt="Photo A" onClose={vi.fn()} />);
    fireEvent.error(screen.getByAltText('Photo A'));
    expect(screen.getByText('Photo could not be loaded')).toBeInTheDocument();

    rerender(<Lightbox src="/b.jpg" alt="Photo B" onClose={vi.fn()} />);
    expect(screen.queryByText('Photo could not be loaded')).toBeNull();
    expect(screen.getByAltText('Photo B')).toBeInTheDocument();
  });
});

describe('PhotoViewer lightbox', () => {
  it('forgets a failed enlarged photo when a photo is enlarged again', () => {
    const posm = {
      id: 'p1',
      slotNo: 1,
      posmType: { id: 't1', code: 'GLOW', name: 'Glow' },
      dimensions: null,
      photo: { key: 'k1', geo: null },
      markup: null,
      qualityFlags: null,
    };
    render(<PhotoViewer posms={[posm] as never} />);
    fireEvent.click(screen.getByRole('button', { name: /Enlarge photo — slot 1/ }));
    fireEvent.error(screen.getByAltText('Element photo (enlarged)'));
    expect(screen.getByText('Photo failed to load')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: /Enlarge photo — slot 1/ }));
    expect(screen.getByAltText('Element photo (enlarged)')).toBeInTheDocument();
  });
});
