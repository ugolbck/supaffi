import type { Affiliate, Program } from "@prisma/client";
import { db } from "@/lib/db";
import { rewardStanding, type Reward } from "@/lib/rewards";

/**
 * How many paying customers an affiliate has brought: distinct referrals
 * (clicks, a promo code sale included) with at least one commission that is
 * neither voided nor flagged. Adjustment rows an older version wrote are left
 * out. Counted in live or test mode only, matching the sale being earned on,
 * so test purchases never lift a live tier.
 */
export async function paidCustomerCount(affiliateId: string, livemode: boolean): Promise<number> {
  const rows = await db.commission.groupBy({
    by: ["clickId"],
    where: {
      affiliateId,
      livemode,
      adjustsCommissionId: null,
      status: { in: ["PENDING", "PAYABLE", "PAID"] },
    },
  });
  return rows.length;
}

/**
 * The affiliate's paying customers in the mode their latest commission was
 * made in, for their dashboard: a product moved from test keys to live ones
 * shows its live count once a live sale arrives.
 */
export async function currentPaidCustomerCount(affiliateId: string): Promise<number> {
  const latest = await db.commission.findFirst({
    where: { affiliateId },
    orderBy: { createdAt: "desc" },
    select: { livemode: true },
  });
  return latest ? paidCustomerCount(affiliateId, latest.livemode) : 0;
}

/**
 * The reward a new commission earns: the affiliate's custom rate when set,
 * otherwise the program the referral was made under, at the tier the
 * affiliate has reached before this payment. Not retroactive: commissions
 * already written keep their amount.
 */
export async function rewardForSale(affiliate: Affiliate, program: Program, livemode: boolean): Promise<Reward> {
  if (affiliate.customCommissionRate !== null) {
    return { kind: "PERCENTAGE", rate: Number(affiliate.customCommissionRate) };
  }
  const tiers = await db.rewardTier.findMany({
    where: { programId: program.id },
    select: { minCustomers: true, value: true },
  });
  const paidCustomers = tiers.length > 0 ? await paidCustomerCount(affiliate.id, livemode) : 0;
  return rewardStanding({ program, tiers, customRate: null, paidCustomers }).reward;
}
