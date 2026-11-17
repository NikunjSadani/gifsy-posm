import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MediaImage } from '../media-image';
import { IMAGE_RETRY_DELAY_MS } from '@/lib/use-image-retry';
import type { MediaRef } from '@/lib/audit/api';

const photo: MediaRef = { key: 'k1', viewPath: '/v1/media/view?key=k1', geo: null };

afterEach(() => {
  vi.useRealTimers();
});

describe('MediaImage (auditor photo tile)', () => {
  it('renders the proxied /api src', () => {
    render(<MediaImage photo={photo} alt="Before" />);
    const img = screen.getByRole('img', { name: 'Before' }) as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('/api/media/view?key=k1');
  });

  it('is lazy + async-decoded (the audit queue renders up to 3 per row — no burst load)', () => {
    render(<MediaImage photo={photo} alt="Thumb" />);
    const img = screen.getByRole('img', { name: 'Thumb' });
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('decoding', 'async');
  });

  it('retries a failed photo ONCE after a short delay, then shows the honest unavailable state', () => {
    vi.useFakeTimers();
    render(<MediaImage photo={photo} alt="Before" />);
    const img = () => screen.getByRole('img', { name: 'Before' }) as HTMLImageElement;

    fireEvent.error(img());
    // not immediately (a 429 burst would just fail again) and not yet "unavailable"
    expect(img().getAttribute('src')).toBe('/api/media/view?key=k1');
    expect(screen.queryByText('Photo could not be loaded')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(IMAGE_RETRY_DELAY_MS);
    });
    expect(img().getAttribute('src')).toBe('/api/media/view?key=k1&retry=1');

    // the second failure is final — no loop
    fireEvent.error(img());
    expect(screen.getByRole('img', { name: 'Before — could not be loaded' })).toBeInTheDocument();
    expect(screen.getByText('Photo could not be loaded')).toBeInTheDocument();
  });

  it('a retry that loads shows the photo, and enlarge opens the canonical src', () => {
    vi.useFakeTimers();
    const onEnlarge = vi.fn();
    render(<MediaImage photo={photo} alt="Before" onEnlarge={onEnlarge} />);
    const img = () => screen.getByRole('img', { name: 'Before' }) as HTMLImageElement;

    fireEvent.error(img());
    act(() => {
      vi.advanceTimersByTime(IMAGE_RETRY_DELAY_MS);
    });
    fireEvent.load(img());
    expect(screen.queryByText('Photo could not be loaded')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Enlarge Before' }));
    expect(onEnlarge).toHaveBeenCalledWith('/api/media/view?key=k1', 'Before', undefined);
  });

  it('by default (detail / before-after tile) requests the FULL image — no size=thumb', () => {
    render(<MediaImage photo={photo} alt="Before" />);
    expect(screen.getByRole('img', { name: 'Before' }).getAttribute('src')).not.toContain('size=');
  });

  describe('thumb (queue tile)', () => {
    it('requests the size=thumb variant, lazy + async-decoded', () => {
      render(<MediaImage photo={photo} alt="Thumb" thumb />);
      const img = screen.getByRole('img', { name: 'Thumb' });
      expect(img.getAttribute('src')).toBe('/api/media/view?key=k1&size=thumb');
      expect(img).toHaveAttribute('loading', 'lazy');
      expect(img).toHaveAttribute('decoding', 'async');
    });

    it('the retry composes onto the thumb URL, and enlarge still opens the FULL image', () => {
      vi.useFakeTimers();
      const onEnlarge = vi.fn();
      render(<MediaImage photo={photo} alt="Thumb" thumb onEnlarge={onEnlarge} />);
      const img = () => screen.getByRole('img', { name: 'Thumb' }) as HTMLImageElement;

      fireEvent.error(img());
      act(() => {
        vi.advanceTimersByTime(IMAGE_RETRY_DELAY_MS);
      });
      expect(img().getAttribute('src')).toBe('/api/media/view?key=k1&size=thumb&retry=1');

      fireEvent.load(img());
      fireEvent.click(screen.getByRole('button', { name: 'Enlarge Thumb' }));
      expect(onEnlarge).toHaveBeenCalledWith('/api/media/view?key=k1', 'Thumb', undefined);
    });
  });

  it('no photo → the "No photo" placeholder (hook still called unconditionally)', () => {
    render(<MediaImage photo={null} alt="After" />);
    expect(screen.getByRole('img', { name: 'After — no photo' })).toBeInTheDocument();
  });
});
