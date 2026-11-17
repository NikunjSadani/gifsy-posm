import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { OutletCode } from '../outlet-code';
import { displayOutletCode, isProvisionalCode } from '@/lib/provisional-code';

afterEach(cleanup);

const MAN = 'MAN-d966530a-d8ac-4c1e-9b1a-1234567890ab';

describe('isProvisionalCode / displayOutletCode', () => {
  it('classifies only the exact MAN- prefix as provisional (mirrors the API)', () => {
    expect(isProvisionalCode(MAN)).toBe(true);
    expect(isProvisionalCode('MAN-')).toBe(true);
    expect(isProvisionalCode('man-abc')).toBe(false);
    expect(isProvisionalCode(' MAN-abc')).toBe(false);
    expect(isProvisionalCode('A8')).toBe(false);
    expect(isProvisionalCode('')).toBe(false);
    expect(isProvisionalCode(null)).toBe(false);
    expect(isProvisionalCode(undefined)).toBe(false);
  });

  it('replaces a provisional code with a readable label and passes real codes through', () => {
    expect(displayOutletCode(MAN)).toBe('Provisional — Outlet ID pending');
    expect(displayOutletCode('OUT-123')).toBe('OUT-123');
    expect(displayOutletCode('')).toBe('');
    expect(displayOutletCode(null)).toBe('');
    expect(displayOutletCode(undefined)).toBe('');
  });
});

describe('<OutletCode>', () => {
  it('renders a real code as plain text with the caller className', () => {
    render(<OutletCode code="OUT-123" className="font-mono text-gray-400" />);
    const el = screen.getByText('OUT-123');
    expect(el).toHaveClass('font-mono', 'text-gray-400');
    expect(screen.queryByText('Provisional')).toBeNull();
  });

  it('renders a MAN- code as a Provisional pill with an explanatory title keeping the raw code', () => {
    render(<OutletCode code={MAN} className="font-mono" pillClassName="shrink-0" />);
    expect(screen.getByText('Provisional')).toBeInTheDocument();
    expect(screen.queryByText(MAN)).toBeNull();
    const pill = screen.getByTestId('outlet-code-provisional');
    expect(pill).toHaveClass('shrink-0');
    expect(pill.getAttribute('title')).toContain('Outlet ID will be assigned by Head Office at approval');
    expect(pill.getAttribute('title')).toContain(MAN);
    // Screen readers get the full meaning, not just "Provisional".
    expect(pill.textContent).toBe('Provisional — Outlet ID pending');
  });

  it('renders nothing for an empty code', () => {
    const { container } = render(<OutletCode code={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});
