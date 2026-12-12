import type { ProgramInput } from "@/lib/program";
import { MAX_TIERS } from "@/lib/rewards";

/** The discount select's "None": a Select item needs a value, and "" is none. */
export const NO_DISCOUNT = "none";

export type ProgramFormValues = {
  name: string;
  defaultCommissionRate: string;
  commissionDurationType: string;
  commissionDurationMonths: string;
  attributionWindowDays: string;
  holdingPeriodDays: string;
  /** Left out by onboarding, which has no such field. Empty means no minimum. */
  minimumPayout?: string;
  /**
   * PERCENTAGE or FIXED. Left out by onboarding, which keeps the stored
   * reward type, amount and tiers and only sets a percentage.
   */
  commissionType?: string;
  /** The amount per payment, with FIXED. */
  fixedAmount?: string;
  /** The amount's currency code, with FIXED. */
  fixedCurrency?: string;
  /** Rows with both fields empty are ignored. */
  tiers?: { minCustomers: string; value: string }[];
};

const AMOUNT = /^\d+(\.\d{1,2})?$/;

/** "10" or "10.5" as "10.00" / "10.50", padded as text so the stored figure is the one typed. */
function parseAmount(raw: string): string | null {
  const value = Number(raw);
  if (!AMOUNT.test(raw) || !Number.isFinite(value) || value >= 1e16) return null;
  const [whole, cents = ""] = raw.split(".");
  return `${whole.replace(/^0+(?=\d)/, "")}.${cents.padEnd(2, "0")}`;
}

function knownCurrency(code: string): boolean {
  try {
    new Intl.NumberFormat("en", { style: "currency", currency: code });
    return true;
  } catch {
    return false;
  }
}

type RewardFields = Pick<ProgramInput, "commissionType" | "fixedCommissionAmount" | "fixedCommissionCurrency" | "rewardTiers">;

/** The reward type, fixed amount and tiers, or nothing when the form had no such fields. */
function validateReward(input: ProgramFormValues, rate: number): { error: string } | { error: null; fields: RewardFields } {
  if (input.commissionType === undefined) return { error: null, fields: {} };
  const type = input.commissionType;
  if (type !== "PERCENTAGE" && type !== "FIXED") return { error: "Invalid commission type" };

  let fixedCommissionAmount: string | null = null;
  let fixedCommissionCurrency: string | null = null;
  if (type === "FIXED") {
    fixedCommissionAmount = parseAmount((input.fixedAmount ?? "").trim());
    if (!fixedCommissionAmount || Number(fixedCommissionAmount) <= 0) {
      return { error: "Fixed amount must be an amount like 10 or 10.00" };
    }
    const currency = (input.fixedCurrency ?? "").trim().toLowerCase();
    if (!/^[a-z]{3}$/.test(currency) || !knownCurrency(currency)) {
      return { error: "Currency must be a three letter code like USD" };
    }
    fixedCommissionCurrency = currency;
  }

  const rows = (input.tiers ?? []).filter((t) => t.minCustomers.trim() !== "" || t.value.trim() !== "");
  if (rows.length > MAX_TIERS) return { error: `A program can have up to ${MAX_TIERS} tiers` };
  const rewardTiers: { minCustomers: number; value: string }[] = [];
  let lastCustomers = 0;
  let lastValue = type === "FIXED" ? Number(fixedCommissionAmount) : rate;
  for (const row of rows) {
    const minCustomers = Number(row.minCustomers.trim());
    if (!Number.isInteger(minCustomers) || minCustomers <= lastCustomers || minCustomers > 1_000_000) {
      return { error: "Each tier needs more paying customers than the one before it" };
    }
    let value: string | null;
    if (type === "FIXED") {
      value = parseAmount(row.value.trim());
    } else {
      const percent = Number(row.value.trim());
      value = row.value.trim() !== "" && Number.isFinite(percent) && percent <= 100 ? percent.toFixed(2) : null;
    }
    if (value === null) {
      return { error: type === "FIXED" ? "Each tier needs an amount like 15 or 15.00" : "Each tier rate must be no more than 100" };
    }
    if (Number(value) <= lastValue) return { error: "Each tier must pay more than the one before it" };
    rewardTiers.push({ minCustomers, value });
    lastCustomers = minCustomers;
    lastValue = Number(value);
  }

  return { error: null, fields: { commissionType: type, fixedCommissionAmount, fixedCommissionCurrency, rewardTiers } };
}

export function validateProgramInput(
  input: ProgramFormValues
): { error: string; parsed?: undefined } | { error: null; parsed: ProgramInput } {
  if (!input.name.trim()) return { error: "Name is required" };

  // A fixed-amount program ignores its rate, so the rate is only checked for
  // a percentage and kept as it was otherwise.
  const fixed = input.commissionType === "FIXED";
  const rate = Number(input.defaultCommissionRate);
  const rateValid = Number.isFinite(rate) && rate > 0 && rate <= 100;
  if (!fixed && !rateValid) {
    return { error: "Commission rate must be greater than 0 and no more than 100" };
  }

  const durationType = input.commissionDurationType;
  if (durationType !== "ONE_TIME" && durationType !== "FIXED_MONTHS" && durationType !== "FOREVER") {
    return { error: "Invalid commission duration type" };
  }

  let commissionDurationMonths: number | null = null;
  if (durationType === "FIXED_MONTHS") {
    const months = Number(input.commissionDurationMonths);
    if (!Number.isFinite(months) || months <= 0 || !Number.isInteger(months)) {
      return { error: "Enter how many months the commission is paid for" };
    }
    commissionDurationMonths = months;
  }

  const attributionWindowDays = Number(input.attributionWindowDays);
  if (!Number.isFinite(attributionWindowDays) || attributionWindowDays <= 0 || !Number.isInteger(attributionWindowDays)) {
    return { error: "Time to buy must be a whole number of days, at least 1" };
  }

  const holdingPeriodDays = Number(input.holdingPeriodDays);
  if (!Number.isFinite(holdingPeriodDays) || holdingPeriodDays <= 0 || !Number.isInteger(holdingPeriodDays)) {
    return { error: "Paid after must be a whole number of days, at least 1" };
  }

  let minimumPayout: string | null | undefined;
  if (input.minimumPayout !== undefined) {
    const raw = input.minimumPayout.trim();
    const value = Number(raw);
    if (raw && (!/^\d+(\.\d{1,2})?$/.test(raw) || !Number.isFinite(value) || value >= 1e16)) {
      return { error: "Minimum payout must be an amount like 50 or 50.00" };
    }
    // Padded as text, not rounded through a float, so the stored minimum is the one typed.
    const [whole, cents = ""] = raw.split(".");
    minimumPayout = raw && value > 0 ? `${whole.replace(/^0+(?=\d)/, "")}.${cents.padEnd(2, "0")}` : null;
  }

  const reward = validateReward(input, rate);
  if (reward.error !== null) return { error: reward.error };

  return {
    error: null,
    parsed: {
      name: input.name.trim(),
      ...(rateValid && { defaultCommissionRate: rate }),
      ...reward.fields,
      commissionDurationType: durationType,
      commissionDurationMonths,
      attributionWindowDays,
      holdingPeriodDays,
      ...(minimumPayout !== undefined && { minimumPayout }),
    },
  };
}
