'use client';

/**
 * One installation in the audit queue — a clickable card showing the site, submitting vendor,
 * received time, POSM count, small before/after thumbnails and an at-a-glance integrity hint.
 */

import Link from 'next/link';
import { ChevronRight, Package, User, AlertTriangle, Clock, Clock3, UserCheck } from 'lucide-react';
import { MediaImage } from './media-image';
import { OutletCode } from '@/components/ui/outlet-code';
import { formatRelativeTime } from '@/lib/utils';
import { hasIntegrityWarning, type QueueItem } from '@/lib/audit/api';

export function InstallRow({
  item,
  href = `/audit/installations/${item.id}`,
  showAssignee = false,
}: {
  item: QueueItem;
  /** Detail link (the Auditor Admin's read-only queue links into its own area). */
  href?: string;
  /** HO / Auditor Admin: show who the installation is assigned to (multi-auditor plan §4.5). */
  showAssignee?: boolean;
}) {
  const flagged = item.compare.filter((c) => hasIntegrityWarning(c)).length;
  const thumbs = item.compare.slice(0, 3);
  const extra = item.compare.length - thumbs.length;

  return (
    <Link
      href={href}
      className="block bg-white rounded-2xl border border-gray-100 shadow-sm hover:border-[var(--brand-primary)] hover:shadow-md transition-all active:scale-[0.99]"
    >
      <div className="flex items-stretch gap-3 p-3">
        {/* Thumbnails */}
        <div className="flex gap-1 shrink-0">
          {thumbs.map((c) => (
            <MediaImage
              key={c.installPosmId}
              photo={c.installPhoto}
              alt={`${c.posmType.name} install thumbnail`}
              className="h-16 w-16 rounded-xl border border-gray-100"
              thumb
            />
          ))}
          {extra > 0 && (
            <div className="h-16 w-10 rounded-xl bg-gray-50 border border-gray-100 flex items-center justify-center text-xs font-semibold text-gray-500">
              +{extra}
            </div>
          )}
        </div>

        {/* Meta */}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <p className="text-sm font-bold text-gray-900 truncate">{item.site.name}</p>
            <OutletCode code={item.site.code} className="text-[11px] font-mono text-gray-400 shrink-0" pillClassName="shrink-0" />
          </div>
          {item.site.town && <p className="text-xs text-gray-500 truncate">{item.site.town}</p>}

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1.5">
            <span className="inline-flex items-center gap-1 text-[11px] text-gray-600">
              <User className="h-3 w-3 text-gray-400" />
              {item.submittedBy?.name ?? 'Unknown vendor'}
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] text-gray-600">
              <Package className="h-3 w-3 text-gray-400" />
              {item.compare.length} Element{item.compare.length === 1 ? '' : 's'}
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] text-gray-500">
              <Clock className="h-3 w-3 text-gray-400" />
              {formatRelativeTime(item.receivedAt)}
            </span>
          </div>

          {showAssignee && (
            <p className="mt-1.5 inline-flex items-center gap-1 text-[11px]">
              <UserCheck className="h-3 w-3 text-gray-400" aria-hidden="true" />
              <span className="text-gray-500">Assigned to</span>
              {item.assignedAuditor ? (
                <span className="font-semibold text-gray-800">{item.assignedAuditor.name}</span>
              ) : (
                <span className="font-semibold text-red-700">No auditor</span>
              )}
            </p>
          )}

          {/* An element change is waiting with Kwality HO — the item is locked until HO decides. */}
          {item.reclassifyStatus === 'PENDING' && (
            <span className="inline-flex items-center gap-1 mt-1.5 mr-1.5 rounded-lg border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-semibold text-blue-700">
              <Clock3 className="h-3 w-3" aria-hidden="true" />
              With HO
            </span>
          )}

          {flagged > 0 && (
            <span className="inline-flex items-center gap-1 mt-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-700">
              <AlertTriangle className="h-3 w-3" />
              {flagged} to check
            </span>
          )}
        </div>

        <div className="flex items-center">
          <ChevronRight className="h-5 w-5 text-gray-300" />
        </div>
      </div>
    </Link>
  );
}

export default InstallRow;
