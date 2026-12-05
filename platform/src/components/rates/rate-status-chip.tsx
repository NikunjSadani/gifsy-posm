import { Lock } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { RATE_STATUS_LABEL, type RateStatus } from '@/lib/element-rates/api';

/** Draft (gray) · Waiting for HO (amber) · Approved 🔒 (green, with a lock — it is not editable). */
export function RateStatusChip({ status }: { status: RateStatus }) {
  if (status === 'APPROVED') {
    return (
      <Badge variant="success" aria-label="Approved — locked">
        Approved
        <Lock className="h-3 w-3" aria-hidden="true" />
      </Badge>
    );
  }
  if (status === 'SUBMITTED') return <Badge variant="warning">{RATE_STATUS_LABEL.SUBMITTED}</Badge>;
  return <Badge variant="default">{RATE_STATUS_LABEL.DRAFT}</Badge>;
}

export default RateStatusChip;
