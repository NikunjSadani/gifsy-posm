'use client';

import { ImageOff } from 'lucide-react';
import { useImageRetry } from '@/lib/use-image-retry';
import { thumbSrc } from '@/lib/media-thumb';

/**
 * The field install page's small recce-reference pane image (~150–180 px). Requests the cached
 * ≤400 px `size=thumb` variant of `src` (the FULL view URL — the full-screen viewer keeps that), with
 * ONE delayed retry on error (a transient 429/503 while the server is still generating thumbnails, a
 * cold instance) and then an explicit failed state instead of a silent broken image. Natural aspect
 * (block / h-auto / w-full) so the parent's 0..1 MarkupOverlay stays aligned.
 */
export function RecceReferenceThumb({ src }: { src: string }) {
  const img = useImageRetry(thumbSrc(src));
  if (img.failed) {
    return (
      <div className="flex aspect-[4/3] w-full flex-col items-center justify-center gap-1 px-2 text-center text-[11px] text-gray-500">
        <ImageOff className="h-4 w-4" aria-hidden="true" />
        Couldn&apos;t load the recce photo — tap to try full screen
      </div>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element -- auth-gated dynamic media stream
    <img
      src={img.src}
      alt="Recce reference photo"
      decoding="async"
      className="block h-auto w-full"
      onError={img.onError}
    />
  );
}
