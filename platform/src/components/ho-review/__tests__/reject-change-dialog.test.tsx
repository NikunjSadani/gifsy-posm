import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { RejectChangeDialog } from '../reject-change-dialog';

afterEach(cleanup);

const props = () => ({
  siteLabel: 'Shop One (S1)',
  loading: false,
  onSubmit: vi.fn(),
  onCancel: vi.fn(),
});

describe('RejectChangeDialog — HO rejecting an element change is FINAL, remarks required', () => {
  it('warns that rejecting is final and the installation will be rejected', () => {
    render(<RejectChangeDialog open {...props()} />);
    expect(
      screen.getByText('Rejecting the element change is final — the installation will be rejected.'),
    ).toBeInTheDocument();
  });

  it('the reject button is disabled until non-blank remarks are entered (whitespace does not count)', () => {
    const p = props();
    render(<RejectChangeDialog open {...p} />);
    const submit = screen.getByRole('button', { name: /Reject installation/ });
    expect(submit).toBeDisabled();

    const remarks = screen.getByLabelText(/Remarks/);
    fireEvent.change(remarks, { target: { value: '    ' } });
    expect(submit).toBeDisabled();

    fireEvent.change(remarks, { target: { value: '  Wrong element installed  ' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    expect(p.onSubmit).toHaveBeenCalledWith('Wrong element installed');
  });

  it('shows inline validation once the remarks field is touched and left blank', () => {
    render(<RejectChangeDialog open {...props()} />);
    const remarks = screen.getByLabelText(/Remarks/);
    expect(screen.queryByText('Remarks are required.')).toBeNull();
    fireEvent.change(remarks, { target: { value: 'x' } });
    fireEvent.change(remarks, { target: { value: '' } });
    fireEvent.blur(remarks);
    expect(screen.getByText('Remarks are required.')).toBeInTheDocument();
    expect(remarks).toHaveAttribute('aria-invalid', 'true');
  });

  it('re-opens with empty remarks', () => {
    const p = props();
    const { rerender } = render(<RejectChangeDialog open {...p} />);
    fireEvent.change(screen.getByLabelText(/Remarks/), { target: { value: 'stale' } });
    rerender(<RejectChangeDialog open={false} {...p} />);
    rerender(<RejectChangeDialog open {...p} />);
    expect((screen.getByLabelText(/Remarks/) as HTMLTextAreaElement).value).toBe('');
  });

  it('is inert (no submit) while loading', () => {
    const p = { ...props(), loading: true };
    render(<RejectChangeDialog open {...p} />);
    expect(screen.getByRole('button', { name: /Reject installation/ })).toBeDisabled();
  });
});

describe('RejectChangeDialog — remarks length is never silently truncated', () => {
  it('keeps text over 500 chars, shows how far over, and blocks submit until it fits', () => {
    const p = props();
    render(<RejectChangeDialog open {...p} />);
    const remarks = screen.getByLabelText(/Remarks/) as HTMLTextAreaElement;
    const submit = screen.getByRole('button', { name: /Reject installation/ });

    fireEvent.change(remarks, { target: { value: 'x'.repeat(503) } });
    expect(remarks.value).toHaveLength(503); // not truncated
    expect(screen.getByTestId('remarks-counter')).toHaveTextContent('503/500');
    expect(screen.getByTestId('remarks-over-limit')).toHaveTextContent('3 characters over the 500-character limit');
    expect(submit).toBeDisabled();

    fireEvent.change(remarks, { target: { value: 'x'.repeat(500) } });
    expect(screen.queryByTestId('remarks-over-limit')).toBeNull();
    expect(submit).toBeEnabled();
  });
});
