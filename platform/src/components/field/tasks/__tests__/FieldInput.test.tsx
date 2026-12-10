import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import type { FormField } from '@/lib/manual/form-types';

// Records the options each useGeo() call received, so the 20 m accept threshold is assertable.
const { useGeoOpts } = vi.hoisted(() => ({ useGeoOpts: [] as unknown[] }));
vi.mock('@/lib/field/geo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/field/geo')>();
  return {
    ...actual,
    useGeo: (opts?: unknown) => {
      useGeoOpts.push(opts);
      return { coords: null, error: null, loading: false, capture: vi.fn() };
    },
  };
});
vi.mock('@/components/field/capture/CameraCapture', () => ({ CameraCapture: () => <div /> }));
vi.mock('@/lib/field/media-upload', () => ({ uploadMedia: vi.fn() }));

import { FieldInput } from '../FieldInput';

const field = (type: FormField['type']): FormField => ({ id: 'f1', type, label: 'Field', required: false, order: 0 });

beforeEach(() => {
  useGeoOpts.length = 0;
});
afterEach(cleanup);

describe('FieldInput — ad-hoc task GPS keeps the old 20 m instant-accept (no pre-warm)', () => {
  for (const type of ['GPS_POINT', 'CAMERA'] as const) {
    it(`${type} asks useGeo for acceptAccuracyM 20, trustFirstFix (unfenced) and no pre-warm`, () => {
      render(<FieldInput field={field(type)} value={undefined} onChange={vi.fn()} />);
      expect(useGeoOpts.length).toBeGreaterThan(0);
      for (const o of useGeoOpts) expect(o).toEqual({ acceptAccuracyM: 20, trustFirstFix: true });
    });
  }
});
