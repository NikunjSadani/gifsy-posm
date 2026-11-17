'use client';

/**
 * Excel export trigger. Downloads the FULL outlet-execution report (the same ~56-column report the
 * "Total outlets" drill-down produces) — role-scoped by the backend (admin → whole tenant, vendor-HO →
 * their fleet), so this one button and the drill-down export yield the same sheet. The file is fetched
 * from same-origin `/api/analytics/drilldown.xlsx?metric=total-outlets` (the edge proxy injects the
 * auth cookie→Bearer — we NEVER attach an Authorization header manually) into a blob and saved, so the
 * user sees "Preparing…" while it builds and a clear success / error toast afterwards (never silent).
 */

import { useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { drilldownExportUrl } from '@/lib/analytics/api';
import { downloadFile } from '@/lib/download-file';

export function ExportButton({ className = '' }: { className?: string }) {
  const [busy, setBusy] = useState(false);

  const onClick = async () => {
    if (busy) return;
    setBusy(true);
    const err = await downloadFile(drilldownExportUrl('total-outlets'), 'outlet-report.xlsx');
    setBusy(false);
    if (err) toast.error(err);
    else toast.success('Your Excel report is downloading');
  };

  return (
    <button
      type="button"
      onClick={() => void onClick()}
      disabled={busy}
      aria-busy={busy}
      className={`inline-flex items-center gap-2 rounded-xl bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white text-sm font-semibold px-4 py-2.5 active:scale-95 transition-all disabled:opacity-60 disabled:cursor-wait ${className}`}
    >
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
      {busy ? 'Preparing…' : 'Export to Excel'}
    </button>
  );
}

export default ExportButton;
