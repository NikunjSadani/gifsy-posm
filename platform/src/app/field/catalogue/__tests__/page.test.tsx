import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({
  api: { get: (url: string) => apiGet(url), post: vi.fn() },
}));

import CataloguePage from '../page';
import { mediaViewUrl } from '@/lib/field/media-upload';

type Row = Record<string, unknown>;

function posmType(partial: Row & { id: string; code: string; name: string }): Row {
  return {
    clientId: 'kwality',
    isActive: true,
    imageKey: null,
    defaultDimensions: null,
    isGsb: false,
    measurement: 'DIMENSION',
    maxAreaSqFt: null,
    ...partial,
  };
}

const STANDEE = posmType({
  id: 'p1',
  code: 'STD',
  name: 'Standee',
  imageKey: 'posm-media/kwality/standee.jpg',
  defaultDimensions: { width: 2, height: 6, unit: 'ft' },
  maxAreaSqFt: 20,
});
const GSB = posmType({ id: 'p2', code: 'GSB', name: 'Glow Sign Board', isGsb: true });
const DANGLER = posmType({ id: 'p3', code: 'DNG', name: 'Dangler', measurement: 'UNIT' });
// Older payload: only the original four columns — must not crash.
const LEGACY = { id: 'p4', code: 'OLD', name: 'Legacy Item', isActive: true };
const INACTIVE = posmType({ id: 'p5', code: 'GONE', name: 'Retired Item', isActive: false });

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockResolvedValue({ success: true, data: [STANDEE, GSB, DANGLER, LEGACY, INACTIVE] });
});

afterEach(() => {
  cleanup();
});

async function openCard(name: string) {
  const card = await screen.findByRole('button', { name: `View ${name}` });
  await userEvent.click(card);
  const dialog = await screen.findByRole('dialog');
  return { card, dialog };
}

describe('Field Element Catalogue', () => {
  it('renders each active element as a tappable button card (inactive ones hidden)', async () => {
    render(<CataloguePage />);
    expect(await screen.findByRole('button', { name: 'View Standee' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View Glow Sign Board' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View Dangler' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View Legacy Item' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View Retired Item' })).not.toBeInTheDocument();
    expect(apiGet).toHaveBeenCalledWith('/api/posm-types');
  });

  it('opens a labelled modal dialog with name, code, the large image and size rules', async () => {
    render(<CataloguePage />);
    const { dialog } = await openCard('Standee');

    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const title = within(dialog).getByRole('heading', { name: 'Standee' });
    expect(dialog).toHaveAttribute('aria-labelledby', title.id);
    expect(within(dialog).getByText('STD')).toBeInTheDocument();

    const img = within(dialog).getByRole('img', { name: 'Standee' });
    expect(img).toHaveAttribute('src', mediaViewUrl('posm-media/kwality/standee.jpg'));
    expect(img.className).toContain('object-contain');

    expect(within(dialog).getByText('Default size: 2 × 6 ft')).toBeInTheDocument();
    expect(within(dialog).getByText('Max size: 20 sq ft')).toBeInTheDocument();
    expect(within(dialog).queryByText('Only at GSB-approved outlets')).not.toBeInTheDocument();
  });

  it('the 96px list card requests the size=thumb variant (lazy, async); the detail sheet keeps the full image', async () => {
    render(<CataloguePage />);
    const card = await screen.findByRole('button', { name: 'View Standee' });
    const cardImg = within(card).getByRole('img', { name: 'Standee' });
    expect(cardImg).toHaveAttribute('src', `${mediaViewUrl('posm-media/kwality/standee.jpg')}&size=thumb`);
    expect(cardImg).toHaveAttribute('loading', 'lazy');
    expect(cardImg).toHaveAttribute('decoding', 'async');

    const { dialog } = await openCard('Standee');
    const big = within(dialog).getByRole('img', { name: 'Standee' });
    expect(big.getAttribute('src')).not.toContain('size=');
  });

  it('shows the placeholder (no img) when the element has no image, plus the GSB note', async () => {
    render(<CataloguePage />);
    const { dialog } = await openCard('Glow Sign Board');

    expect(within(dialog).queryByRole('img')).not.toBeInTheDocument();
    expect(within(dialog).getByText('No reference image')).toBeInTheDocument();
    expect(within(dialog).getByText('Only at GSB-approved outlets')).toBeInTheDocument();
    expect(within(dialog).queryByText(/Max size/)).not.toBeInTheDocument();
  });

  it('falls back to the placeholder when the image fails to load', async () => {
    render(<CataloguePage />);
    const { dialog } = await openCard('Standee');

    fireEvent.error(within(dialog).getByRole('img', { name: 'Standee' }));
    expect(await within(dialog).findByText('No reference image')).toBeInTheDocument();
    expect(within(dialog).queryByRole('img')).not.toBeInTheDocument();
  });

  it('shows "Unit-based" for a UNIT element and no size lines', async () => {
    render(<CataloguePage />);
    const { dialog } = await openCard('Dangler');

    expect(within(dialog).getByText('Unit-based (no dimensions)')).toBeInTheDocument();
    expect(within(dialog).queryByText(/Default size/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/Max size/)).not.toBeInTheDocument();
  });

  it('tolerates a legacy payload with none of the optional columns', async () => {
    render(<CataloguePage />);
    const { dialog } = await openCard('Legacy Item');

    expect(within(dialog).getByText('OLD')).toBeInTheDocument();
    expect(within(dialog).getByText('No reference image')).toBeInTheDocument();
    expect(within(dialog).queryByRole('list')).not.toBeInTheDocument();
  });

  it('closes via the X button and returns focus to the tapped card', async () => {
    render(<CataloguePage />);
    const { card, dialog } = await openCard('Standee');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(card).toHaveFocus());
  });

  it('the X button has a ≥44px hit area', async () => {
    render(<CataloguePage />);
    const { dialog } = await openCard('Standee');
    const close = within(dialog).getByRole('button', { name: 'Close' });
    expect(close.className).toContain('h-11');
    expect(close.className).toContain('w-11');
  });

  it('keeps the last item rendered while closing (title never blanks), then shows the next tapped item', async () => {
    render(<CataloguePage />);
    const { dialog } = await openCard('Standee');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    // During/after the close the sheet never re-renders with an empty title.
    expect(screen.queryByRole('heading', { name: '' })).toBeNull();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const next = await openCard('Dangler');
    expect(within(next.dialog).getByRole('heading', { name: 'Dangler' })).toBeInTheDocument();
  });

  it('closes on Escape and returns focus to the tapped card', async () => {
    render(<CataloguePage />);
    const { card } = await openCard('Glow Sign Board');

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(card).toHaveFocus());
  });

  it('closes when the backdrop is tapped', async () => {
    render(<CataloguePage />);
    const { dialog } = await openCard('Dangler');

    // Radix dismisses on a pointerdown outside the content (the overlay sits there).
    const overlay = dialog.previousElementSibling as HTMLElement;
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('recovers from a load error via Try again', async () => {
    apiGet.mockResolvedValueOnce({ success: false, error: 'Network down' });
    render(<CataloguePage />);
    expect(await screen.findByText('Network down')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Try again/ }));
    expect(await screen.findByRole('button', { name: 'View Standee' })).toBeInTheDocument();
    expect(apiGet).toHaveBeenCalledTimes(2);
  });

  it('moves focus into the dialog on open', async () => {
    render(<CataloguePage />);
    const { dialog } = await openCard('Standee');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  });
});
