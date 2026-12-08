'use client';

/**
 * Auditor Admin — the Recce Report, the same report HO sees including the cost columns (multi-auditor
 * O2; the API decides which columns a role gets). The vendor filter is loaded from the rates vendor list
 * (`/element-rates/vendors`), because the vendors master behind HO's filter is HO-only.
 */

import { RecceReportScreen } from '@/components/reports/recce-report-screen';

export default function AuditorAdminReportsPage() {
  return <RecceReportScreen vendorSource="rates" />;
}
