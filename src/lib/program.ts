import { db } from "@/lib/db";
import { assertOwnsMerchant } from "@/lib/ownership";
import type { CommissionDurationType, CommissionType } from "@prisma/client";
import { uniqueSlug } from "@/lib/slug";
import type { CouponList } from "@/lib/coupon";
import { paymentProviderFor } from "@/lib/payments";
import { decrypt } from "@/lib/crypto";
import { baseReward, tiersSummary, type Reward } from "@/lib/rewards";

export type ProgramInput = {
  name: string;
  /** Left out when a fixed-amount program was saved without a valid rate: the stored one stays. */
  defaultCommissionRate?: number;
  /** The reward fields. Left out by onboarding, which keeps them as stored. See src/lib/rewards.ts. */
  commissionType?: CommissionType;
  fixedCommissionAmount?: string | null;
  fixedCommissionCurrency?: string | null;
  /** Replaces every tier of the program. */
  rewardTiers?: { minCustomers: number; value: string }[];
  commissionDurationType: CommissionDurationType;
  commissionDurationMonths: number | null;
  attributionWindowDays: number;
  holdingPeriodDays: number;
  /** Left out by onboarding, which keeps the stored value (open by default). */
  signupOpen?: boolean;
  /** Two decimals, or null for none. Left out by onboarding too. */
  minimumPayout?: string | null;
  /** Left out by onboarding too. Null takes the discount away. See `programDiscount`. */
  discountRef?: string | null;
  discountLabel?: string | null;
  /** Left out by onboarding too. Only on with a discount. */
  linkDiscount?: boolean;
};

/**
 * The discounts a program's form offers. Null when the payment provider is not
 * connected yet, or has no promo codes.
 */
export async function couponsForProgramForm(ownerId: string, merchantId: string): Promise<CouponList | null> {
  const merchant = await db.merchant.findFirst({
    where: { id: merchantId, ownerId },
    select: { paymentProvider: true, paymentKeyEnc: true, paymentSandbox: true },
  });
  const codes = merchant && paymentProviderFor(merchant).promoCodes;
  if (!merchant?.paymentKeyEnc || !codes) return null;
  return codes.listDiscounts(merchant);
}

/**
 * Whether the product's Stripe key is a test one, so a link into Stripe's
 * dashboard opens test mode, where that key's coupons live.
 */
export async function stripeTestMode(ownerId: string, merchantId: string): Promise<boolean> {
  const merchant = await db.merchant.findFirst({
    where: { id: merchantId, ownerId },
    select: { paymentProvider: true, paymentKeyEnc: true },
  });
  if (merchant?.paymentProvider !== "STRIPE" || !merchant.paymentKeyEnc) return false;
  return /^(sk|rk)_test_/.test(decrypt(merchant.paymentKeyEnc));
}

/**
 * The discount a program's form picked, with what it gives a customer, ready
 * to store. An unchanged pick keeps the label already stored, so saving the
 * rest of the terms never depends on the provider answering.
 */
export async function programDiscount(
  ownerId: string,
  merchantId: string,
  programId: string | null,
  couponId: string
): Promise<{ error: string } | { error: null; discountRef: string | null; discountLabel: string | null }> {
  if (couponId === "") return { error: null, discountRef: null, discountLabel: null };
  const merchant = await db.merchant.findFirst({
    where: { id: merchantId, ownerId },
    select: {
      paymentProvider: true,
      paymentKeyEnc: true,
      paymentSandbox: true,
      programs: { where: { id: programId ?? "" }, select: { discountRef: true, discountLabel: true } },
    },
  });
  if (!merchant) throw new Error("Merchant not found");
  const current = merchant.programs[0];
  if (current?.discountRef === couponId) {
    return { error: null, discountRef: couponId, discountLabel: current.discountLabel };
  }
  const provider = paymentProviderFor(merchant);
  if (!provider.promoCodes) return { error: `${provider.name} has no promo codes` };
  if (!merchant.paymentKeyEnc) return { error: `Connect ${provider.name} first` };
  const coupon = await provider.promoCodes.discountById(merchant, couponId);
  if (!coupon.ok) return { error: coupon.error };
  return { error: null, discountRef: couponId, discountLabel: coupon.label };
}

export async function createProgram(
  ownerId: string,
  merchantId: string,
  input: ProgramInput
): Promise<{ id: string; slug: string }> {
  await assertOwnsMerchant(ownerId, merchantId);

  const slug = await uniqueSlug(input.name, "program", async (candidate) =>
    Boolean(
      await db.program.findFirst({
        where: { merchantId, slug: candidate },
        select: { id: true },
      })
    )
  );

  const { rewardTiers, defaultCommissionRate, ...rest } = input;
  return db.program.create({
    data: {
      merchantId,
      slug,
      ...rest,
      // A fixed-amount program never reads its rate; the column needs one.
      defaultCommissionRate: defaultCommissionRate ?? 0,
      ...(rewardTiers?.length && { rewardTiers: { create: rewardTiers } }),
    },
    select: { id: true, slug: true },
  });
}

/** A program's tiers in the order they are reached. */
const TIERS_SELECT = { select: { minCustomers: true, value: true }, orderBy: { minCustomers: "asc" } } as const;

function tiersOut(tiers: { minCustomers: number; value: unknown }[]): { minCustomers: number; value: string }[] {
  return tiers.map((t) => ({ minCustomers: t.minCustomers, value: Number(t.value).toFixed(2) }));
}

export async function listProgramsForMerchant(
  ownerId: string,
  merchantId: string
): Promise<
  {
    id: string;
    slug: string;
    name: string;
    defaultCommissionRate: unknown;
    commissionDurationType: CommissionDurationType;
    commissionDurationMonths: number | null;
    attributionWindowDays: number;
    holdingPeriodDays: number;
    signupOpen: boolean;
    discountRef: string | null;
    discountLabel: string | null;
    linkDiscount: boolean;
    minimumPayout: string | null;
    commissionType: CommissionType;
    /** Two decimals. Null on a percentage program. */
    fixedCommissionAmount: string | null;
    fixedCommissionCurrency: string | null;
    rewardTiers: { minCustomers: number; value: string }[];
    affiliateCount: number;
  }[]
> {
  await assertOwnsMerchant(ownerId, merchantId);

  const programs = await db.program.findMany({
    where: { merchantId },
    select: {
      id: true,
      slug: true,
      name: true,
      defaultCommissionRate: true,
      commissionDurationType: true,
      commissionDurationMonths: true,
      attributionWindowDays: true,
      holdingPeriodDays: true,
      signupOpen: true,
      discountRef: true,
      discountLabel: true,
      linkDiscount: true,
      minimumPayout: true,
      commissionType: true,
      fixedCommissionAmount: true,
      fixedCommissionCurrency: true,
      rewardTiers: TIERS_SELECT,
      _count: { select: { affiliates: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  // The product overview's Programs card reads this to say how many
  // affiliates each program has without a second round trip per row. The
  // Programs screen's cards read the duration/window/holding fields too, so
  // that grid doesn't need a second query per card either.
  return programs.map(({ _count, minimumPayout, fixedCommissionAmount, rewardTiers, ...program }) => ({
    ...program,
    minimumPayout: minimumPayout?.toFixed(2) ?? null,
    fixedCommissionAmount: fixedCommissionAmount?.toFixed(2) ?? null,
    rewardTiers: tiersOut(rewardTiers),
    affiliateCount: _count.affiliates,
  }));
}

export async function getProgramForMerchant(
  ownerId: string,
  merchantId: string,
  programSlug: string
): Promise<{
  id: string;
  slug: string;
  name: string;
  defaultCommissionRate: unknown;
  commissionDurationType: CommissionDurationType;
  commissionDurationMonths: number | null;
  attributionWindowDays: number;
  holdingPeriodDays: number;
} | null> {
  const merchant = await db.merchant.findFirst({
    where: { id: merchantId, ownerId },
    select: { id: true },
  });
  if (!merchant) return null;

  return db.program.findFirst({
    where: { slug: programSlug, merchantId },
    select: {
      id: true,
      slug: true,
      name: true,
      defaultCommissionRate: true,
      commissionDurationType: true,
      commissionDurationMonths: true,
      attributionWindowDays: true,
      holdingPeriodDays: true,
    },
  });
}

export async function updateProgram(
  ownerId: string,
  merchantId: string,
  programId: string,
  input: ProgramInput
): Promise<void> {
  await assertOwnsMerchant(ownerId, merchantId);

  const existing = await db.program.findFirst({
    where: { id: programId, merchantId },
    select: { id: true },
  });
  if (!existing) {
    throw new Error("Program not found");
  }

  // The tiers are replaced as a set with the terms, in one transaction, so a
  // sale never reads half of an edit. Commissions already written keep their
  // amounts.
  const { rewardTiers, ...rest } = input;
  await db.$transaction([
    db.program.update({ where: { id: programId }, data: rest }),
    ...(rewardTiers
      ? [
          db.rewardTier.deleteMany({ where: { programId } }),
          db.rewardTier.createMany({ data: rewardTiers.map((t) => ({ ...t, programId })) }),
        ]
      : []),
  ]);
}

// Public — no Owner/session context. Scoped only by merchantId (resolved
// from the request's Host header by the caller), not by ownership, since
// this backs the public signup page.
//
// Looked up by slug: this is the one Program identifier that appears in a
// link sent to a stranger, and a cuid there reads like a tracking id.
export type ProgramForSignup = {
  id: string;
  name: string;
  /** Percentage, e.g. 20 for 20%. Decimal is not serialisable to a client component. */
  defaultCommissionRate: number;
  commissionDurationType: CommissionDurationType;
  commissionDurationMonths: number | null;
  attributionWindowDays: number;
  /** What a customer using one of the affiliate's codes gets. Null: no codes. */
  discountLabel: string | null;
  /** The reward, a percentage or a fixed amount. See src/lib/rewards.ts. */
  reward: Reward;
  /** The tiers in one line, e.g. "30% from 10 paying customers · 35% from 25". Null: no tiers. */
  tiers: string | null;
};

export async function getProgramForSignup(
  merchantId: string,
  programSlug: string,
  /** Opens a closed program too, for someone the Owner invited to it. */
  options: { invited?: boolean } = {}
): Promise<ProgramForSignup | null> {
  const program = await db.program.findFirst({
    where: { slug: programSlug, merchantId, ...(options.invited ? {} : { signupOpen: true }) },
    select: {
      id: true,
      name: true,
      defaultCommissionRate: true,
      commissionDurationType: true,
      commissionDurationMonths: true,
      attributionWindowDays: true,
      discountRef: true,
      discountLabel: true,
      commissionType: true,
      fixedCommissionAmount: true,
      fixedCommissionCurrency: true,
      rewardTiers: TIERS_SELECT,
    },
  });
  if (!program) return null;
  const { discountRef, discountLabel, commissionType, fixedCommissionAmount, fixedCommissionCurrency, rewardTiers, ...rest } =
    program;
  const rewardColumns = {
    commissionType,
    defaultCommissionRate: program.defaultCommissionRate,
    fixedCommissionAmount,
    fixedCommissionCurrency,
  };
  return {
    ...rest,
    defaultCommissionRate: Number(program.defaultCommissionRate),
    discountLabel: discountRef ? discountLabel : null,
    reward: baseReward(rewardColumns),
    tiers: tiersSummary(rewardColumns, rewardTiers),
  };
}

/**
 * A program's name when it exists but has sign-ups closed, so its signup link
 * can say "invite only" rather than "not found". Null otherwise.
 */
export async function getClosedProgramName(merchantId: string, programSlug: string): Promise<string | null> {
  const program = await db.program.findFirst({
    where: { slug: programSlug, merchantId, signupOpen: false },
    select: { name: true },
  });
  return program?.name ?? null;
}

// Public, like getProgramForSignup: the program the bare affiliate address
// signs people up to, which is the oldest one still open.
export async function getDefaultProgramSlug(merchantId: string): Promise<string | null> {
  const program = await db.program.findFirst({
    where: { merchantId, signupOpen: true },
    orderBy: { createdAt: "asc" },
    select: { slug: true },
  });
  return program?.slug ?? null;
}
