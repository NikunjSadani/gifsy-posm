import { ConflictException } from '@nestjs/common';
import { HoReviewStatus, Prisma, RecceMode, RecceStatus } from '@prisma/client';

/**
 * D6 (owner FINAL, 2026-11-07): an ASM rejection is TERMINAL for the APP flow ONLY. Once an outlet's
 * APP recce is rejected by the ASM, that recce can't be re-captured and no new APP recce may be made
 * there; the outlet leaves the field "Recce to do" (app) list. MANUAL recces are FULLY UNAFFECTED
 * ("manual is outside the app flow"): manual create / resubmit / HO attach / HO approve never consult
 * this rule. "Site closed" below therefore always means "the APP flow at this outlet is closed".
 */
export const ASM_REJECTED_FINAL_MESSAGE =
  'Rejected by ASM — this is final; no further app recces at this outlet.';

/**
 * The exact marker of an ASM rejection. ApprovalService.reject() (the ASM lane) can only act on an
 * APP recce still at `hoReviewStatus NONE` (its loadForMutation pins NONE) and sets `status REJECTED`
 * WITHOUT touching hoReviewStatus — so an ASM-rejected recce is `APP + REJECTED + NONE`. An HO
 * rejection (RecceHoReviewService.reject) always sets BOTH `status REJECTED` AND `hoReviewStatus
 * REJECTED`, for APP and MANUAL alike, so the two can never be confused.
 */
export const ASM_REJECTED_WHERE = {
  recceMode: RecceMode.APP,
  status: RecceStatus.REJECTED,
  hoReviewStatus: HoReviewStatus.NONE,
} as const satisfies Prisma.RecceWhereInput;

/** Row-level twin of {@link ASM_REJECTED_WHERE} (is THIS recce the ASM-rejected one?). */
export function isAsmRejected(r: {
  recceMode: RecceMode; status: RecceStatus; hoReviewStatus: HoReviewStatus;
}): boolean {
  return (
    r.recceMode === RecceMode.APP &&
    r.status === RecceStatus.REJECTED &&
    r.hoReviewStatus === HoReviewStatus.NONE
  );
}

type RecceReader = Pick<Prisma.TransactionClient, 'recce'>;

/**
 * The app-flow-closed rule: a site's APP flow is CLOSED ⇔ it carries an ASM-rejected recce (manual
 * recces are never gated by this). Runs against the given
 * client — the root client for a fail-fast pre-check, or the write transaction so the check and the
 * write share one transaction. `clientId` pins the tenant.
 */
export async function isSiteClosedByAsm(
  client: RecceReader,
  clientId: string,
  siteId: string,
): Promise<boolean> {
  const hit = await client.recce.findFirst({
    where: { clientId, siteId, ...ASM_REJECTED_WHERE },
    select: { id: true },
  });
  return !!hit;
}

/** 409 {@link ASM_REJECTED_FINAL_MESSAGE} when the site is closed by an ASM rejection. */
export async function assertSiteNotClosedByAsm(
  client: RecceReader,
  clientId: string,
  siteId: string,
): Promise<void> {
  if (await isSiteClosedByAsm(client, clientId, siteId)) {
    throw new ConflictException(ASM_REJECTED_FINAL_MESSAGE);
  }
}

/**
 * Batch form for list views: the subset of `siteIds` that are closed by an ASM rejection, in ONE
 * query. `clientId` undefined = an un-assumed platform read (the site ids already come from scoped rows).
 */
export async function closedSiteIds(
  client: RecceReader,
  clientId: string | undefined,
  siteIds: string[],
): Promise<Set<string>> {
  const unique = [...new Set(siteIds)];
  if (unique.length === 0) return new Set();
  const rows = await client.recce.findMany({
    where: { ...(clientId !== undefined ? { clientId } : {}), siteId: { in: unique }, ...ASM_REJECTED_WHERE },
    select: { siteId: true },
  });
  return new Set(rows.map((r) => r.siteId));
}
