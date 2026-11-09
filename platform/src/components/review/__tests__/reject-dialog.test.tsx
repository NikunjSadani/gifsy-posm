import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { RejectDialog } from '../reject-dialog';

afterEach(cleanup);

describe('RejectDialog (ASM) — D6 rejection is final', () => {
  it('warns that rejecting is final for the app recce (manual still possible); no re-capture promise', () => {
    render(<RejectDialog open siteLabel="Outlet 9" onConfirm={() => {}} onCancel={() => {}} />);
    expect(screen.getByTestId('reject-final-warning')).toHaveTextContent(
      'Rejecting is final — no further app recce at this outlet (manual recces are still possible).',
    );
    expect(screen.queryByText(/asked to re-capture/i)).toBeNull();
  });

  it('still requires a reason code before confirming, then sends it', () => {
    const onConfirm = vi.fn();
    render(<RejectDialog open onConfirm={onConfirm} onCancel={() => {}} />);
    const confirm = screen.getByRole('button', { name: 'Reject recce' });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'BLURRY' } });
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith({ reasonCode: 'BLURRY' });
  });

  it('resets the chosen reason each time it re-opens', () => {
    const { rerender } = render(<RejectDialog open onConfirm={() => {}} onCancel={() => {}} />);
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'BLURRY' } });
    rerender(<RejectDialog open={false} onConfirm={() => {}} onCancel={() => {}} />);
    rerender(<RejectDialog open onConfirm={() => {}} onCancel={() => {}} />);
    expect((screen.getByLabelText(/Reason/) as HTMLSelectElement).value).toBe('');
  });
});

describe('RejectDialog — warning semantics', () => {
  it('the final-rejection warning is a note (static guidance), not an alert', () => {
    render(<RejectDialog open onConfirm={() => {}} onCancel={() => {}} />);
    expect(screen.getByTestId('reject-final-warning')).toHaveAttribute('role', 'note');
  });
});
