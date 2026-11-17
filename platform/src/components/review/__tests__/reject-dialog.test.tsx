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

describe('RejectDialog (HO) — an HO rejection is NOT final: it goes back to the field', () => {
  // API truth: RecceHoReviewService.reject sets status=REJECTED + hoReviewStatus=REJECTED, and
  // RecceService resubmit re-opens exactly that (NOT the ASM-rejected APP+NONE marker).
  it('variant="ho" shows the send-back warning, never the ASM "final" wording', () => {
    render(<RejectDialog open variant="ho" siteLabel="Outlet 9" onConfirm={() => {}} onCancel={() => {}} />);
    expect(screen.queryByTestId('reject-final-warning')).toBeNull();
    const warning = screen.getByTestId('reject-sendback-warning');
    expect(warning).toHaveAttribute('role', 'note');
    expect(warning).toHaveTextContent(
      'The recce goes back to the field team to re-capture and resubmit — it returns to Head-Office review.',
    );
    expect(warning).not.toHaveTextContent(/final/i);
    expect(warning).not.toHaveTextContent(/won’t be able to re-capture/i);
  });

  it('default (no variant) keeps the ASM wording byte-identical', () => {
    render(<RejectDialog open onConfirm={() => {}} onCancel={() => {}} />);
    expect(screen.getByTestId('reject-final-warning')).toHaveTextContent(
      'Rejecting is final — no further app recce at this outlet (manual recces are still possible).' +
        'The vendor won’t be able to re-capture it or log a new app recce there.',
    );
  });
});

describe('RejectDialog — warning semantics', () => {
  it('the final-rejection warning is a note (static guidance), not an alert', () => {
    render(<RejectDialog open onConfirm={() => {}} onCancel={() => {}} />);
    expect(screen.getByTestId('reject-final-warning')).toHaveAttribute('role', 'note');
  });
});
