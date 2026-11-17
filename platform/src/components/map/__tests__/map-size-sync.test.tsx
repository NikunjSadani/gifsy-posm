import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';

const box = { w: 0, h: 0 };
const el = document.createElement('div');
Object.defineProperty(el, 'clientWidth', { get: () => box.w });
Object.defineProperty(el, 'clientHeight', { get: () => box.h });
const fakeMap = { getContainer: () => el, invalidateSize: vi.fn() };
vi.mock('react-leaflet', () => ({ useMap: () => fakeMap }));

let roCallback: (() => void) | null = null;
class FakeRO {
  constructor(cb: () => void) {
    roCallback = cb;
  }
  observe() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', FakeRO);

import { MapSizeSync } from '../map-size-sync';

afterEach(() => {
  cleanup();
  fakeMap.invalidateSize.mockReset();
  Object.assign(box, { w: 0, h: 0 });
});

describe('MapSizeSync', () => {
  it('does nothing while the container is 0 px, then re-measures and re-fits once it gets a size', () => {
    const onVisible = vi.fn();
    render(<MapSizeSync onBecameVisible={onVisible} />);
    act(() => roCallback?.());
    expect(fakeMap.invalidateSize).not.toHaveBeenCalled();
    expect(onVisible).not.toHaveBeenCalled();

    Object.assign(box, { w: 800, h: 400 });
    act(() => roCallback?.());
    expect(fakeMap.invalidateSize).toHaveBeenCalledTimes(1);
    expect(onVisible).toHaveBeenCalledTimes(1);

    // A later resize just re-measures; it does not re-fit (the user may have panned).
    Object.assign(box, { w: 900, h: 400 });
    act(() => roCallback?.());
    expect(fakeMap.invalidateSize).toHaveBeenCalledTimes(2);
    expect(onVisible).toHaveBeenCalledTimes(1);
    // Keeps the centre (Leaflet default pan:true) — never pan:false, which pins the top-left corner.
    expect(fakeMap.invalidateSize.mock.calls.every((c) => c.length === 0)).toBe(true);

    // Hidden and shown again: re-measure only, the user's pan/zoom is NOT thrown away by a re-fit.
    Object.assign(box, { w: 0, h: 0 });
    act(() => roCallback?.());
    Object.assign(box, { w: 900, h: 400 });
    act(() => roCallback?.());
    expect(onVisible).toHaveBeenCalledTimes(1);
  });

  it('a map that mounted with a real size never re-fits (only re-measures)', () => {
    Object.assign(box, { w: 800, h: 400 });
    const onVisible = vi.fn();
    render(<MapSizeSync onBecameVisible={onVisible} />);
    act(() => roCallback?.());
    expect(fakeMap.invalidateSize).toHaveBeenCalled();
    expect(onVisible).not.toHaveBeenCalled();
  });
});
