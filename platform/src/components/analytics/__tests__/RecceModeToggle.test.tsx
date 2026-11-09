import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { RecceModeToggle } from '../RecceModeToggle';

afterEach(cleanup);

describe('RecceModeToggle', () => {
  it('renders an accessible radiogroup with All / App / Manual and one tab stop', () => {
    render(<RecceModeToggle value="APP" onChange={() => {}} />);
    const group = screen.getByRole('radiogroup', { name: 'Recce source' });
    expect(group).toBeInTheDocument();
    const radios = screen.getAllByRole('radio');
    expect(radios.map((r) => r.textContent)).toEqual(['All', 'App', 'Manual']);
    expect(screen.getByRole('radio', { name: 'App' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'All' })).toHaveAttribute('aria-checked', 'false');
    // Roving tabindex: only the checked option is in the tab order.
    expect(radios.map((r) => r.getAttribute('tabindex'))).toEqual(['-1', '0', '-1']);
  });

  it('calls onChange on click (not for the already-selected option)', () => {
    const onChange = vi.fn();
    render(<RecceModeToggle value="ALL" onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Manual' }));
    expect(onChange).toHaveBeenCalledWith('MANUAL');
    onChange.mockClear();
    fireEvent.click(screen.getByRole('radio', { name: 'All' }));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('Arrow keys move + select (wrapping), Home/End jump, focus follows', () => {
    const onChange = vi.fn();
    render(<RecceModeToggle value="ALL" onChange={onChange} />);
    const all = screen.getByRole('radio', { name: 'All' });
    fireEvent.keyDown(all, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('APP');
    expect(screen.getByRole('radio', { name: 'App' })).toHaveFocus();
    fireEvent.keyDown(all, { key: 'ArrowLeft' }); // wraps to the end
    expect(onChange).toHaveBeenLastCalledWith('MANUAL');
    fireEvent.keyDown(all, { key: 'End' });
    expect(onChange).toHaveBeenLastCalledWith('MANUAL');
  });

  it('every option is a ≥44px tap target', () => {
    render(<RecceModeToggle value="ALL" onChange={() => {}} />);
    for (const r of screen.getAllByRole('radio')) {
      expect(r.className).toContain('min-h-[44px]');
      expect(r.className).toContain('min-w-[44px]');
    }
  });

  it('exposes aria-busy while the selected mode loads', () => {
    render(<RecceModeToggle value="APP" onChange={() => {}} busy />);
    expect(screen.getByRole('radiogroup')).toHaveAttribute('aria-busy', 'true');
  });
});
