'use client';

/**
 * Auditor Admin — element rates: enter / edit drafts, submit, upload, history (the auditor mode of the
 * shared RatesScreen; HO approves in Admin → Element rates). Multi-auditor decision 10.
 */

import { RatesScreen } from '@/components/rates/rates-screen';

export default function AuditorAdminRatesPage() {
  return <RatesScreen mode="auditor" />;
}
