import { Prisma, SiteStatus } from '@prisma/client';

/** The Site fields captured in the audit trail's old/new Json columns. */
export interface SiteSnapshotSource {
  id: string; code: string; name: string; phone: string | null;
  lat: Prisma.Decimal | null; lng: Prisma.Decimal | null;
  region?: string | null; state?: string | null; cluster?: string | null;
  town: string | null; rsCode: string | null; rsName?: string | null;
  asmIdCode?: string | null;
  beatName?: string | null; channel?: string | null; address?: string | null;
  pincode?: string | null; vendorId: string | null; asmUserId: string | null;
  gsbAllowed?: boolean; status: SiteStatus;
}

/**
 * Plain (Decimal-free) snapshot for the audit trail — ONE definition shared by the single-record
 * paths (SitesService) and the bulk-deactivate job (SiteBulkEngine), so both write identical
 * DEACTIVATE audit entries.
 */
export function siteAuditSnapshot(site: SiteSnapshotSource): Prisma.InputJsonValue {
  return {
    id: site.id, code: site.code, name: site.name, phone: site.phone,
    lat: site.lat != null ? site.lat.toString() : null,
    lng: site.lng != null ? site.lng.toString() : null,
    region: site.region ?? null, state: site.state ?? null, cluster: site.cluster ?? null,
    town: site.town, rsCode: site.rsCode, rsName: site.rsName ?? null,
    asmIdCode: site.asmIdCode ?? null,
    beatName: site.beatName ?? null, channel: site.channel ?? null, address: site.address ?? null,
    pincode: site.pincode ?? null,
    vendorId: site.vendorId, asmUserId: site.asmUserId,
    // gsbAllowed governs the GSB recce gate — capture it so toggles are auditable.
    gsbAllowed: site.gsbAllowed ?? false, status: site.status,
  };
}
