'use client';

/**
 * Field capture policy — the READ-ONLY slice of the tenant's capture settings the field app needs
 * (`GET /api/settings/capture/field` → `{ geoFenceEnabled, maxAccuracyMeters }`).
 *
 * Used to cap the GPS early-accept threshold at the tenant's accuracy cap, so the app never
 * instantly accepts a fix the server would treat as unverifiable. Shared by every capture card (a
 * module-level cached promise, one request at a time) and reused for 60 s — the next capture-screen
 * mount after that re-fetches; a failed fetch is not cached, so the next screen retries. While loading
 * or on failure the threshold is null = NO instant accept (the capture still resolves via the 5 s best
 * / 15 s deadline) — never a guessed number that could exceed a low tenant cap. The server stays the
 * authority on the fence + accuracy verdict.
 */

import { useEffect, useState } from 'react';
import { api } from '@/lib/api-client';
import { GEO_ACCEPT_ACCURACY_M } from '@/lib/field/geo';

export interface FieldCapturePolicy {
  geoFenceEnabled: boolean;
  maxAccuracyMeters: number;
}

export const FIELD_CAPTURE_POLICY_URL = '/api/settings/capture/field';

/** The instant-accept threshold for a policy: min(50 m, tenant cap). Unknown / malformed → null =
 *  NO instant accept (a guessed threshold could exceed a tenant cap below it). */
export function acceptAccuracyFor(policy: FieldCapturePolicy | null): number | null {
  const cap = policy?.maxAccuracyMeters;
  if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) return null;
  return Math.min(GEO_ACCEPT_ACCURACY_M, cap);
}

/** How long (ms) a loaded policy is reused before the next capture-screen mount re-fetches it. */
export const FIELD_POLICY_TTL_MS = 60_000;

/** The shared load: `loadedAt` is null while the request is in flight (one request at a time). */
let cached: { promise: Promise<FieldCapturePolicy | null>; loadedAt: number | null } | null = null;

/** Load the field capture policy (shared by concurrent callers; reused for FIELD_POLICY_TTL_MS).
 *  Never rejects. */
export function loadFieldCapturePolicy(): Promise<FieldCapturePolicy | null> {
  if (cached && (cached.loadedAt === null || Date.now() - cached.loadedAt < FIELD_POLICY_TTL_MS)) {
    return cached.promise;
  }
  const entry: { promise: Promise<FieldCapturePolicy | null>; loadedAt: number | null } = {
    promise: Promise.resolve(null),
    loadedAt: null,
  };
  entry.promise = (async () => {
    let v: FieldCapturePolicy | null = null;
    try {
      const res = await api.get<FieldCapturePolicy>(FIELD_CAPTURE_POLICY_URL);
      v = res?.success && res.data ? res.data : null;
    } catch {
      v = null;
    }
    if (cached === entry) {
      // A failure is not cached — the next caller (e.g. the next screen) retries.
      if (v === null) cached = null;
      else entry.loadedAt = Date.now();
    }
    return v;
  })();
  cached = entry;
  return entry.promise;
}

/** The instant-accept threshold for the current tenant: null (no instant accept) until the policy
 *  loads, and if it cannot be read; then min(50 m, tenant cap). */
export function useFieldAcceptAccuracyM(): number | null {
  const [acceptM, setAcceptM] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    void loadFieldCapturePolicy().then((p) => {
      if (alive) setAcceptM(acceptAccuracyFor(p));
    });
    return () => {
      alive = false;
    };
  }, []);
  return acceptM;
}

/** Test-only: forget the cached policy. */
export function __resetFieldCapturePolicyForTests(): void {
  cached = null;
}
