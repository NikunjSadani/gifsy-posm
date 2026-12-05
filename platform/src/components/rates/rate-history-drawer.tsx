'use client';

import { useEffect, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { Spinner } from '@/components/ui/spinner';
import { formatPaise } from '@/lib/money';
import { formatDateTime } from '@/lib/utils';
import { ratesApi, RATE_EVENT_LABEL, type ElementRate, type RateEvent } from '@/lib/element-rates/api';

/**
 * Right-side history drawer for one rate: every transition (who, when, old → new amount, reason),
 * newest first. Loads on open; honest loading / error / empty states.
 */
export function RateHistoryDrawer({
  rate,
  title,
  onClose,
}: {
  rate: ElementRate | null;
  /** e.g. "VEN-01 · Maharashtra · Glow Board". */
  title: string;
  onClose: () => void;
}) {
  const [events, setEvents] = useState<RateEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);

  // Reset during render when the rate changes (not in an effect) so a stale list never flashes.
  const id = rate?.id ?? null;
  if (id !== loadedFor) {
    setLoadedFor(id);
    setEvents(null);
    setError(null);
  }

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    ratesApi.history(id).then((res) => {
      if (cancelled) return;
      if (res.success) {
        const list = [...(res.data ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        setEvents(list);
      } else {
        setError(res.error || 'Could not load the rate history.');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [id]);

  return (
    <Modal
      open={rate !== null}
      onOpenChange={(o) => !o && onClose()}
      title="Rate history"
      description={title}
      className="left-auto right-0 top-0 translate-x-0 translate-y-0 h-full max-h-screen max-w-md rounded-none rounded-l-2xl"
    >
      {error ? (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
          {error}
        </div>
      ) : events === null ? (
        <div className="flex justify-center py-10">
          <Spinner size="md" />
        </div>
      ) : events.length === 0 ? (
        <p className="text-sm text-gray-500 py-6 text-center">No history recorded yet.</p>
      ) : (
        <ol className="space-y-3" aria-label="Rate history events">
          {events.map((e) => {
            const who = e.actorName || '—';
            const hasAmount = e.fromPaise != null || e.toPaise != null;
            return (
              <li key={e.id} className="rounded-xl border border-gray-200 bg-white p-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-gray-900">{RATE_EVENT_LABEL[e.action] ?? e.action}</p>
                  <time className="text-xs text-gray-500" dateTime={e.createdAt}>
                    {formatDateTime(e.createdAt)}
                  </time>
                </div>
                <p className="text-xs text-gray-500 mt-0.5">by {who}</p>
                {hasAmount && (
                  <p className="mt-1.5 flex items-center gap-1.5 text-sm tabular-nums text-gray-700">
                    <span>{formatPaise(e.fromPaise)}</span>
                    <ArrowRight className="h-3.5 w-3.5 text-gray-400" aria-label="to" />
                    <span className="font-medium">{formatPaise(e.toPaise)}</span>
                  </p>
                )}
                {e.reason && <p className="mt-1.5 text-sm text-gray-700">Reason: {e.reason}</p>}
              </li>
            );
          })}
        </ol>
      )}
    </Modal>
  );
}

export default RateHistoryDrawer;
