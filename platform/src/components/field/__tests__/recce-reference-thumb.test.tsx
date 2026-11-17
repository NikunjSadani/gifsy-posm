import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { RecceReferenceThumb } from '../recce-reference-thumb';
import { IMAGE_RETRY_DELAY_MS } from '@/lib/use-image-retry';

const FULL = '/api/media/view?key=posm-media%2Fc1%2Fa.jpg';

describe('RecceReferenceThumb (field install reference pane)', () => {
  afterEach(() => vi.useRealTimers());

  it('requests the cached thumb variant, lazily + async-decoded', () => {
    render(<RecceReferenceThumb src={FULL} />);
    const img = screen.getByAltText('Recce reference photo');
    expect(img.getAttribute('src')).toBe(`${FULL}&size=thumb`);
    expect(img.getAttribute('decoding')).toBe('async');
  });

  it('retries once after a delay, then shows an honest failed state (no broken image)', () => {
    vi.useFakeTimers();
    render(<RecceReferenceThumb src={FULL} />);
    fireEvent.error(screen.getByAltText('Recce reference photo'));
    act(() => { vi.advanceTimersByTime(IMAGE_RETRY_DELAY_MS); });
    const retried = screen.getByAltText('Recce reference photo');
    expect(retried.getAttribute('src')).toBe(`${FULL}&size=thumb&retry=1`);

    fireEvent.error(retried);
    expect(screen.queryByAltText('Recce reference photo')).toBeNull();
    expect(screen.getByText(/couldn.t load the recce photo/i)).toBeTruthy();
  });
});
