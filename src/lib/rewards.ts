import type { CommissionType } from "@prisma/client";
import { formatMoney } from "@/lib/format";

/**
 * What one earning payment pays an affiliate: a share of it, or a flat amount.
 *
 * A flat amount is set in one currency and only earns on sales in that
 * currency. Supaffi has no exchange rates and never converts, so a sale in
 * another currency earns nothing rather than a number that means something
 * else there (10 USD is not 10 JPY).
 *
 * Tiers raise the reward once an affiliate has brought enough paying
 * customers: distinct referrals with a commission that is neither voided nor
 * flagged. A tier applies to commissions created after it was reached; earlier
 * ones keep their amount. An affiliate's custom rate replaces all of this.
 */
export type Reward =
  | { kind: "PERCENTAGE"; rate: number }
  | { kind: "FIXED"; amount: string; currency: string };

export type RewardTier = { minCustomers: number; value: string };

/** The reward columns of a program, as Prisma returns them. */
export type ProgramReward = {
  commissionType: CommissionType;
  defaultCommissionRate: unknown;
  fixedCommissionAmount: unknown;
  fixedCommissionCurrency: string | null;
};

export const MAX_TIERS = 3;

function rewardWithValue(program: ProgramReward, value: unknown): Reward {
  if (program.commissionType === "FIXED") {
    return {
      kind: "FIXED",
      amount: Number(value ?? 0).toFixed(2),
      currency: (program.fixedCommissionCurrency ?? "").toLowerCase(),
    };
  }
  return { kind: "PERCENTAGE", rate: Number(value ?? 0) };
}

/** The program's own reward, before any tier. */
export function baseReward(program: ProgramReward): Reward {
  return rewardWithValue(
    program,
    program.commissionType === "FIXED" ? program.fixedCommissionAmount : program.defaultCommissionRate
  );
}

/** Tiers in the order they are reached. */
export function sortedTiers(tiers: readonly { minCustomers: number; value: unknown }[]): RewardTier[] {
  return [...tiers]
    .map((t) => ({ minCustomers: t.minCustomers, value: String(t.value) }))
    .sort((a, b) => a.minCustomers - b.minCustomers);
}

/**
 * Where an affiliate stands: the reward their next commission earns, and the
 * tier after it, if any. A custom rate stands outside the tiers.
 */
export function rewardStanding(input: {
  program: ProgramReward;
  tiers: readonly { minCustomers: number; value: unknown }[];
  customRate: unknown;
  paidCustomers: number;
}): { reward: Reward; next: { minCustomers: number; reward: Reward } | null; tiered: boolean } {
  if (input.customRate !== null && input.customRate !== undefined) {
    return { reward: { kind: "PERCENTAGE", rate: Number(input.customRate) }, next: null, tiered: false };
  }
  const tiers = sortedTiers(input.tiers);
  let reward = baseReward(input.program);
  let next: { minCustomers: number; reward: Reward } | null = null;
  for (const tier of tiers) {
    if (input.paidCustomers >= tier.minCustomers) {
      reward = rewardWithValue(input.program, tier.value);
    } else {
      next = { minCustomers: tier.minCustomers, reward: rewardWithValue(input.program, tier.value) };
      break;
    }
  }
  return { reward, next, tiered: tiers.length > 0 };
}

/** "20%", "12.5%", "$10.00". */
export function formatReward(reward: Reward): string {
  if (reward.kind === "FIXED") return formatMoney(reward.amount, reward.currency);
  return `${Number(reward.rate.toFixed(2))}%`;
}

/** A reward as the rate and fixed amount `termsLine` and the signup screen take. */
export function termsFields(reward: Reward): { rate: number; fixed: { amount: string; currency: string } | null } {
  return reward.kind === "FIXED"
    ? { rate: 0, fixed: { amount: reward.amount, currency: reward.currency } }
    : { rate: reward.rate, fixed: null };
}

/** Whether a sale in this currency can earn anything under this reward. */
export function rewardCanEarn(reward: Reward, currency: string): boolean {
  if (reward.kind === "FIXED") {
    return reward.currency === currency.toLowerCase() && Number(reward.amount) > 0;
  }
  return reward.rate > 0;
}

function customers(count: number): string {
  return `${count} paying ${count === 1 ? "customer" : "customers"}`;
}

/**
 * The affiliate's tier progress in one line, or null when the program has no
 * tiers or a custom rate replaces them.
 */
export function tierProgressLine(standing: ReturnType<typeof rewardStanding>, paidCustomers: number): string | null {
  if (!standing.tiered) return null;
  if (standing.next) {
    const more = standing.next.minCustomers - paidCustomers;
    return `You have ${customers(paidCustomers)}. ${more} more to earn ${formatReward(standing.next.reward)}.`;
  }
  return `You have ${customers(paidCustomers)}, so you earn the top rate.`;
}

/** The owner's summary of a program's tiers: "30% from 10 paying customers · 35% from 25". */
export function tiersSummary(program: ProgramReward, tiers: readonly { minCustomers: number; value: unknown }[]): string | null {
  const sorted = sortedTiers(tiers);
  if (sorted.length === 0) return null;
  return sorted
    .map((t, i) => `${formatReward(rewardWithValue(program, t.value))} from ${i === 0 ? customers(t.minCustomers) : t.minCustomers}`)
    .join(" · ");
}
