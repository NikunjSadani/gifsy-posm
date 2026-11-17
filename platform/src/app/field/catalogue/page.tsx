'use client';

/**
 * POSM Catalogue (field reference) — a browse-all list of the tenant's ACTIVE POSM types with their
 * reference photo, name, code and default dimensions, so a field executive can see what each POSM
 * item looks like before/while capturing. Read-only; images stream auth-gated via /api/media/view.
 *
 * Tapping a card opens a detail view (the shared Radix `Modal`, laid out as a bottom sheet on phones)
 * with the reference image at a large size plus the element's measurement / size-cap / GSB rules.
 */

import { useEffect, useRef, useState } from 'react';
import { Images, RefreshCw, ShieldCheck } from 'lucide-react';
import { api } from '@/lib/api-client';
import { Spinner } from '@/components/ui/spinner';
import { Modal } from '@/components/ui/modal';
import { mediaViewUrl } from '@/lib/field/media-upload';
import { thumbSrc } from '@/lib/media-thumb';
import { cn } from '@/lib/utils';

/**
 * One `PosmType` row from `GET /api/posm-types`. Everything beyond id/code/name/isActive is
 * optional + nullable so an older API payload (pre element-type-config) can never crash the view.
 */
interface CatalogueItem {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
  imageKey?: string | null;
  defaultDimensions?: { width: number; height: number; unit: string } | null;
  measurement?: 'DIMENSION' | 'UNIT' | null;
  maxAreaSqFt?: number | null;
  isGsb?: boolean | null;
}

const dims = (p: CatalogueItem) =>
  p.defaultDimensions ? `${p.defaultDimensions.width} × ${p.defaultDimensions.height} ${p.defaultDimensions.unit}` : null;

/**
 * The reference image, or the `Images` placeholder when there is no key OR the stream fails to load
 * (deleted object, expired session). Remount per element (`key`) so a failure never carries over.
 */
function ElementImage({
  item,
  className,
  iconClassName,
  placeholderLabel,
  thumb = false,
}: {
  item: CatalogueItem;
  className?: string;
  iconClassName?: string;
  placeholderLabel?: string;
  /** List card (96 px): request the cached ≤400 px `size=thumb` variant, lazily. The detail sheet stays full. */
  thumb?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  if (!item.imageKey || failed) {
    return (
      <div className="flex flex-col items-center justify-center gap-2" data-testid="element-image-placeholder">
        <Images className={iconClassName} aria-hidden />
        {placeholderLabel && <p className="text-sm text-gray-400">{placeholderLabel}</p>}
      </div>
    );
  }
  const full = mediaViewUrl(item.imageKey);
  return thumb ? (
    // eslint-disable-next-line @next/next/no-img-element -- auth-gated media stream, not a static asset
    <img
      src={thumbSrc(full)}
      alt={item.name}
      className={className}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  ) : (
    // eslint-disable-next-line @next/next/no-img-element -- auth-gated media stream, not a static asset
    <img src={full} alt={item.name} className={className} onError={() => setFailed(true)} />
  );
}

export default function CataloguePage() {
  const [items, setItems] = useState<CatalogueItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  // `selected` is the item the sheet SHOWS; `detailOpen` is whether it is open. Closing only flips
  // `detailOpen`, so the last item stays rendered while Radix plays the close animation (clearing it
  // on close blanked the sheet mid-animation). The next tap replaces it.
  const [selected, setSelected] = useState<CatalogueItem | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  // The card that opened the detail view — focus returns here on close (Radix only restores focus
  // to a Dialog.Trigger, and one modal serves every card).
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  // `loading` starts true for the first fetch; a retry sets it in the click handler (not here — a
  // synchronous setState in the effect body trips react-hooks/set-state-in-effect).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const res = await api.get<CatalogueItem[]>('/api/posm-types');
      if (cancelled) return;
      if (res.success) {
        setItems(res.data.filter((p) => p.isActive));
        setError(null);
      } else {
        setError(res.error || 'Could not load the catalogue.');
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const measurementLine = (p: CatalogueItem) =>
    p.measurement === 'UNIT' ? 'Unit-based (no dimensions)' : dims(p) ? `Default size: ${dims(p)}` : null;

  return (
    <div className="px-4 py-5 fade-in">
      <div className="mb-4">
        <h1 className="text-lg font-bold text-gray-900">Element Catalogue</h1>
        <p className="text-sm text-gray-500 mt-0.5">All active Element types and what they look like.</p>
      </div>

      {loading ? (
        <div className="flex justify-center py-16">
          <Spinner size="lg" />
        </div>
      ) : error ? (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm text-center py-12 px-6">
          <div className="text-3xl mb-2">⚠️</div>
          <p className="text-sm text-gray-600">{error}</p>
          <button
            onClick={() => {
              setLoading(true);
              setReloadKey((k) => k + 1);
            }}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)] text-white text-sm font-semibold px-4 py-2 active:scale-95 transition-all"
          >
            <RefreshCw className="h-4 w-4" /> Try again
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm text-center py-12 px-6">
          <div className="mx-auto mb-3 h-12 w-12 rounded-2xl bg-gray-100 flex items-center justify-center">
            <Images className="h-6 w-6 text-gray-400" />
          </div>
          <p className="text-sm font-medium text-gray-700">No Element types yet</p>
          <p className="text-xs text-gray-500 mt-1">Your admin hasn’t added any Element types.</p>
        </div>
      ) : (
        <ul className="space-y-3">
          {items.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                aria-label={`View ${p.name}`}
                onClick={(e) => {
                  triggerRef.current = e.currentTarget;
                  setSelected(p);
                  setDetailOpen(true);
                }}
                className="w-full text-left bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden flex hover:bg-gray-50 active:bg-gray-100 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] focus-visible:ring-offset-2"
              >
                <div className="h-24 w-24 shrink-0 bg-gray-50 flex items-center justify-center">
                  <ElementImage key={p.imageKey ?? 'none'} item={p} className="h-full w-full object-cover" iconClassName="h-7 w-7 text-gray-300" thumb />
                </div>
                <div className="flex-1 min-w-0 px-4 py-3 flex flex-col justify-center">
                  <p className="font-semibold text-gray-900 truncate">{p.name}</p>
                  <p className="font-mono text-xs text-gray-500 mt-0.5 truncate">{p.code}</p>
                  {p.measurement !== 'UNIT' && dims(p) && (
                    <p className="text-xs text-gray-400 mt-1">Default size: {dims(p)}</p>
                  )}
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}

      <Modal
        open={detailOpen && selected !== null}
        onOpenChange={(open) => {
          if (!open) setDetailOpen(false);
        }}
        title={selected?.name ?? ''}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          triggerRef.current?.focus();
        }}
        // Bottom sheet on phones (sits above the z-40 bottom nav; dvh so iOS Safari's toolbar can't
        // hide the bottom; clears the home-indicator safe area), centred card from `sm` up.
        className={cn(
          'top-auto bottom-0 translate-y-0 rounded-b-none max-h-[92dvh] p-5',
          'pb-[calc(1.25rem+env(safe-area-inset-bottom))]',
          'sm:top-1/2 sm:bottom-auto sm:-translate-y-1/2 sm:rounded-b-2xl sm:max-h-[90dvh] sm:pb-6',
        )}
      >
        {selected && (
          <div className="space-y-4">
            <p className="font-mono text-xs text-gray-500 -mt-3 break-all">{selected.code}</p>

            <div className="rounded-xl bg-gray-50 overflow-hidden flex items-center justify-center min-h-48">
              <ElementImage
                key={selected.id}
                item={selected}
                className="w-full max-h-[55dvh] object-contain"
                iconClassName="h-12 w-12 text-gray-300"
                placeholderLabel="No reference image"
              />
            </div>

            {(measurementLine(selected) || selected.maxAreaSqFt != null || selected.isGsb) && (
              <ul className="space-y-1.5 text-sm text-gray-700">
                {measurementLine(selected) && <li>{measurementLine(selected)}</li>}
                {selected.maxAreaSqFt != null && <li>Max size: {selected.maxAreaSqFt} sq ft</li>}
                {selected.isGsb && (
                  <li className="flex items-center gap-1.5 text-amber-700">
                    <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden />
                    Only at GSB-approved outlets
                  </li>
                )}
              </ul>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
