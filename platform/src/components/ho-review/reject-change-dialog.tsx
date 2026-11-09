'use client';

/**
 * HO "reject element change" modal (owner decision 2026-11-07).
 *
 * Rejecting an auditor's proposed element change is FINAL: the whole installation becomes rejected
 * (terminal — the same end state as an upheld audit rejection). So, unlike the optional-note
 * UpholdDialog, HO's REMARKS ARE REQUIRED: the submit button stays disabled until the trimmed remarks
 * are non-blank, and a touched-but-blank field shows an inline error. Submit is disabled while in
 * flight; backdrop/Escape are inert while loading.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Loader2, XCircle } from 'lucide-react';
import { useFocusTrap } from '@/components/audit/use-focus-trap';

const REMARKS_MAX = 500;

export function RejectChangeDialog({
  open,
  siteLabel,
  loading,
  onSubmit,
  onCancel,
}: {
  open: boolean;
  siteLabel: string;
  loading: boolean;
  /** Called with the TRIMMED, non-blank remarks. */
  onSubmit: (remarks: string) => void;
  onCancel: () => void;
}) {
  const [remarks, setRemarks] = useState('');
  const [touched, setTouched] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const fieldId = useId();
  const errorId = useId();

  // Fresh remarks each open — adjusted during render on the closed→open transition, not in an effect.
  const [prevOpen, setPrevOpen] = useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (open) {
      setRemarks('');
      setTouched(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !loading) onCancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, loading, onCancel]);

  useFocusTrap(open, dialogRef);

  if (!open) return null;

  const trimmed = remarks.trim();
  const showError = touched && trimmed.length === 0;
  // Never silently truncate (a paste would lose the tail unseen): let the text through, say how far
  // over the limit it is, and block submit until it fits.
  const overBy = remarks.length - REMARKS_MAX;
  const overLimit = overBy > 0;

  return (
    <div
      className="fixed inset-0 z-[100] bg-black/50 flex items-center justify-center p-4 fade-in"
      role="dialog"
      aria-modal="true"
      aria-label="Reject element change"
      onClick={() => !loading && onCancel()}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="w-full max-w-md bg-white rounded-2xl shadow-xl p-5 focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="h-10 w-10 rounded-xl bg-red-50 flex items-center justify-center shrink-0">
            <XCircle className="h-5 w-5 text-[var(--brand-primary)]" />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-bold text-gray-900">Reject the element change?</h2>
            <p className="text-sm text-gray-600 mt-0.5">{siteLabel}</p>
          </div>
        </div>

        <p className="mt-3 flex items-start gap-1.5 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-red-800">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>Rejecting the element change is final — the installation will be rejected.</span>
        </p>

        <label htmlFor={fieldId} className="block mt-4 text-xs font-semibold text-gray-500">
          Remarks (required)
        </label>
        <textarea
          id={fieldId}
          value={remarks}
          onChange={(e) => {
            setRemarks(e.target.value);
            setTouched(true);
          }}
          onBlur={() => setTouched(true)}
          rows={3}
          required
          aria-required="true"
          aria-invalid={showError || overLimit ? 'true' : 'false'}
          aria-describedby={showError ? errorId : undefined}
          placeholder="Why the element change is rejected…"
          className={`mt-1 w-full text-sm text-gray-900 bg-white rounded-xl border px-3 py-2 focus:outline-none resize-none ${
            showError || overLimit ? 'border-red-400 focus:border-red-500' : 'border-gray-200 focus:border-[var(--brand-primary)]'
          }`}
        />
        <div className="flex items-start justify-between gap-2">
          {showError ? (
            <p id={errorId} role="alert" className="text-xs font-medium text-red-600">
              Remarks are required.
            </p>
          ) : overLimit ? (
            <p role="alert" data-testid="remarks-over-limit" className="text-xs font-medium text-red-600">
              {overBy} character{overBy === 1 ? '' : 's'} over the {REMARKS_MAX}-character limit — shorten to submit.
            </p>
          ) : (
            <span />
          )}
          <span
            data-testid="remarks-counter"
            aria-live="polite"
            className={`text-[10px] ${overLimit ? 'font-semibold text-red-600' : 'text-gray-400'}`}
          >
            {remarks.length}/{REMARKS_MAX}
          </span>
        </div>

        <div className="mt-3 flex items-center justify-end gap-2">
          <button
            onClick={onCancel}
            disabled={loading}
            className="rounded-xl border border-gray-200 px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-50 active:scale-95 transition-all"
          >
            Cancel
          </button>
          <button
            onClick={() => trimmed && !overLimit && onSubmit(trimmed)}
            disabled={loading || trimmed.length === 0 || overLimit}
            className="inline-flex items-center gap-2 rounded-xl bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white font-bold px-5 py-2 text-sm disabled:opacity-50 disabled:cursor-not-allowed active:scale-95 transition-all"
          >
            {loading && <Loader2 className="h-4 w-4 animate-spin" />}
            Reject installation
          </button>
        </div>
      </div>
    </div>
  );
}

export default RejectChangeDialog;
