import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { notifyCommission } from "@/lib/notify";

/**
 * Writes a commission unless the Owner has confirmed its referral as a self
 * referral, or its affiliate is not active, checked again at the moment of
 * writing.
 *
 * The handlers check the click when an event starts, then spend seconds on
 * Stripe reads before they write. A confirmation landing in that window voided
 * the click's unpaid rows before this one existed, so the new row earned. The
 * click is held for share while it is read and the row written, and
 * `confirmCommissionFraud` takes the same click for update before it voids:
 * either the confirmation waits and then voids this row, or this waits and
 * then finds the click confirmed.
 *
 * Returns whether a row was written. A payment already recorded still throws
 * the unique constraint error the callers treat as a redelivery.
 */
export async function createCommissionUnlessSelfReferral(args: {
  data: Prisma.CommissionUncheckedCreateInput;
}): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const [click] = await tx.$queryRaw<{ fraudConfirmedAt: Date | null }[]>`
      SELECT "fraudConfirmedAt" FROM "Click" WHERE id = ${args.data.clickId} FOR SHARE`;
    if (!click || click.fraudConfirmedAt !== null) return false;
    // Only an active affiliate earns. One waiting for approval or declined
    // has no click to earn through, so this is the last line, not the first.
    const [affiliate] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM "Affiliate" WHERE id = ${args.data.affiliateId} FOR SHARE`;
    if (affiliate?.status !== "ACTIVE") return false;
    const created = await tx.commission.create({ ...args, select: { id: true } });
    await notifyCommission(tx, created.id);
    return true;
  });
}
