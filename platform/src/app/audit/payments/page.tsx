'use client';

/**
 * `/audit/payments` — moved. Auditors lost payment preview / generate / history in the multi-auditor
 * change (docs/plans/MULTI-AUDITOR-PLAN.md decision 11): the Auditor Admin runs payments now. This page
 * exists only so an old bookmark doesn't 404 — it says where payments went and returns to `/audit`.
 */

import { useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Info } from 'lucide-react';

const REDIRECT_DELAY_MS = 4000;

export default function AuditPaymentsMovedPage() {
  const router = useRouter();

  useEffect(() => {
    const t = setTimeout(() => router.replace('/audit'), REDIRECT_DELAY_MS);
    return () => clearTimeout(t);
  }, [router]);

  return (
    <div className="fade-in max-w-lg">
      <div role="status" className="flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900">
        <Info className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
        <div>
          <p className="font-semibold">Payments have moved</p>
          <p className="mt-1">
            Payment reports are now run by your Auditor Admin, so auditors no longer have a Payments page. Taking you
            to your audit dashboard…
          </p>
        </div>
      </div>
      <Link
        href="/audit"
        className="mt-4 inline-flex items-center rounded-xl bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white text-sm font-semibold px-4 py-2 active:scale-95 transition-all"
      >
        Go to the audit dashboard
      </Link>
    </div>
  );
}
