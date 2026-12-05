'use client';

import { useState } from 'react';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';

/**
 * A "reason required" dialog (HO send-back / unlock). The confirm button stays disabled until a
 * non-blank reason is typed; a backend refusal shows in place without closing. `notice` carries the
 * consequence copy (e.g. "the approved amount stays in force until a new one is approved").
 */
export function ReasonDialog({
  open,
  onOpenChange,
  title,
  description,
  notice,
  confirmLabel,
  destructive = false,
  loading = false,
  error,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  notice?: React.ReactNode;
  confirmLabel: string;
  destructive?: boolean;
  loading?: boolean;
  error?: string | null;
  onConfirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  const trimmed = reason.trim();

  return (
    <Modal
      open={open}
      onOpenChange={(o) => {
        // Not dismissible (Escape / outside click / ×) while the request is in flight — the outcome must
        // land in this dialog, not vanish with it.
        if (!o && loading) return;
        if (!o) setReason('');
        onOpenChange(o);
      }}
      title={title}
      description={description}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (trimmed && !loading) onConfirm(trimmed);
        }}
        className="flex flex-col gap-3"
      >
        {notice && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-800">{notice}</div>
        )}
        {error && (
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
            {error}
          </div>
        )}
        <label htmlFor="reason-dialog-reason" className="text-sm font-medium text-gray-700">
          Reason <span className="text-red-600">*</span>
        </label>
        <textarea
          id="reason-dialog-reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={3}
          maxLength={500}
          required
          disabled={loading}
          className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:border-[var(--brand-primary)] focus:ring-[var(--brand-primary)]/20"
          placeholder="Tell the auditor why"
        />
        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" variant="outline" onClick={() => !loading && onOpenChange(false)} disabled={loading}>
            Cancel
          </Button>
          <Button type="submit" variant={destructive ? 'destructive' : 'primary'} loading={loading} disabled={!trimmed}>
            {confirmLabel}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export default ReasonDialog;
