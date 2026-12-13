// Fixed and tiered rewards: the amount maths, where an affiliate stands, the
// form's validation, and the tier read the sale handlers make. Destructive on
// the scratch DATABASE_URL.
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import type { Program } from "@prisma/client";
import { db } from "@/lib/db";
import { commissionAmountFor } from "@/lib/worker/commission";
import { paidCustomerCount, rewardForSale } from "@/lib/worker/reward";
import { rewardCanEarn, rewardStanding, formatReward, tierProgressLine, type Reward } from "@/lib/rewards";
import { validateProgramInput } from "@/lib/programValidation";
import { prorateCommission } from "@/lib/worker/reversal";
import { clearReferralTables, seedMerchant, seedOwner, seedReferral } from "./worker/referralFixtures";

const usd10: Reward = { kind: "FIXED", amount: "10.00", currency: "usd" };

describe("commissionAmountFor", () => {
  it("takes a percentage of the base, as before", () => {
    expect(commissionAmountFor({ kind: "PERCENTAGE", rate: 20 }, 5000, "usd").toFixed(2)).toBe("10.00");
  });

  it("pays a fixed amount whatever the sale comes to", () => {
    expect(commissionAmountFor(usd10, 4900, "usd").toFixed(2)).toBe("10.00");
    expect(commissionAmountFor(usd10, 4900, "USD").toFixed(2)).toBe("10.00");
  });

  it("never pays more than the payment after discounts", () => {
    expect(commissionAmountFor(usd10, 799, "usd").toFixed(2)).toBe("7.99");
    expect(commissionAmountFor(usd10, 0, "usd").toFixed(2)).toBe("0.00");
  });

  it("pays nothing on a sale in another currency, never converting", () => {
    expect(commissionAmountFor(usd10, 4900, "eur").toFixed(2)).toBe("0.00");
    expect(rewardCanEarn(usd10, "eur")).toBe(false);
    expect(rewardCanEarn(usd10, "usd")).toBe(true);
  });

  it("reads a zero decimal currency's base in whole units", () => {
    const yen: Reward = { kind: "FIXED", amount: "500.00", currency: "jpy" };
    expect(commissionAmountFor(yen, 3000, "jpy").toFixed(2)).toBe("500.00");
    expect(commissionAmountFor(yen, 300, "jpy").toFixed(2)).toBe("300.00");
  });

  it("is prorated by a partial refund like a percentage, and voided by a full one", () => {
    expect(prorateCommission({ gross: "10.00", chargeTotal: 4900, refunded: 2450 })).toEqual({ void: false, amount: 5 });
    expect(prorateCommission({ gross: "10.00", chargeTotal: 4900, refunded: 4900 })).toEqual({ void: true });
  });
});

describe("rewardStanding", () => {
  const program = { commissionType: "PERCENTAGE" as const, defaultCommissionRate: "20", fixedCommissionAmount: null, fixedCommissionCurrency: null };
  const tiers = [
    { minCustomers: 25, value: "35" },
    { minCustomers: 10, value: "30" },
  ];

  it("climbs the tiers as paying customers add up", () => {
    expect(rewardStanding({ program, tiers, customRate: null, paidCustomers: 9 })).toMatchObject({
      reward: { kind: "PERCENTAGE", rate: 20 },
      next: { minCustomers: 10, reward: { kind: "PERCENTAGE", rate: 30 } },
    });
    expect(rewardStanding({ program, tiers, customRate: null, paidCustomers: 10 }).reward).toEqual({ kind: "PERCENTAGE", rate: 30 });
    expect(rewardStanding({ program, tiers, customRate: null, paidCustomers: 40 })).toMatchObject({
      reward: { kind: "PERCENTAGE", rate: 35 },
      next: null,
    });
  });

  it("lets a custom rate replace the program and its tiers", () => {
    const standing = rewardStanding({ program, tiers, customRate: "12.5", paidCustomers: 40 });
    expect(standing).toEqual({ reward: { kind: "PERCENTAGE", rate: 12.5 }, next: null, tiered: false });
    expect(tierProgressLine(standing, 40)).toBeNull();
  });

  it("tells the affiliate what the next tier needs, in one line", () => {
    expect(tierProgressLine(rewardStanding({ program, tiers, customRate: null, paidCustomers: 1 }), 1)).toBe(
      "You have 1 paying customer. 9 more to earn 30%."
    );
    expect(tierProgressLine(rewardStanding({ program, tiers, customRate: null, paidCustomers: 30 }), 30)).toBe(
      "You have 30 paying customers, so you earn the top rate."
    );
    expect(tierProgressLine(rewardStanding({ program, tiers: [], customRate: null, paidCustomers: 3 }), 3)).toBeNull();
  });

  it("formats a fixed reward in its own currency", () => {
    expect(formatReward(usd10)).toBe("$10.00");
    expect(formatReward({ kind: "PERCENTAGE", rate: 12.5 })).toBe("12.5%");
  });
});

describe("validateProgramInput, reward fields", () => {
  const base = {
    name: "Partners",
    defaultCommissionRate: "20",
    commissionDurationType: "FOREVER",
    commissionDurationMonths: "",
    attributionWindowDays: "60",
    holdingPeriodDays: "30",
  };

  it("leaves the reward alone when the form has no such fields", () => {
    const result = validateProgramInput(base);
    expect(result.parsed).not.toHaveProperty("commissionType");
    expect(result.parsed).not.toHaveProperty("rewardTiers");
  });

  it("parses a fixed amount and ignores the rate", () => {
    const result = validateProgramInput({ ...base, defaultCommissionRate: "", commissionType: "FIXED", fixedAmount: "9.5", fixedCurrency: "EUR" });
    expect(result.error).toBeNull();
    expect(result.parsed).toMatchObject({ commissionType: "FIXED", fixedCommissionAmount: "9.50", fixedCommissionCurrency: "eur", rewardTiers: [] });
    expect(result.parsed).not.toHaveProperty("defaultCommissionRate");
  });

  it("refuses a bad amount or currency", () => {
    expect(validateProgramInput({ ...base, commissionType: "FIXED", fixedAmount: "0", fixedCurrency: "usd" }).error).toBe(
      "Fixed amount must be an amount like 10 or 10.00"
    );
    expect(validateProgramInput({ ...base, commissionType: "FIXED", fixedAmount: "10", fixedCurrency: "dollars" }).error).toBe(
      "Currency must be a three letter code like USD"
    );
  });

  it("wants tiers that climb in customers and in reward", () => {
    const tiered = (tiers: { minCustomers: string; value: string }[]) => validateProgramInput({ ...base, commissionType: "PERCENTAGE", tiers });
    expect(tiered([{ minCustomers: "10", value: "30" }, { minCustomers: "", value: "" }]).parsed?.rewardTiers).toEqual([
      { minCustomers: 10, value: "30.00" },
    ]);
    expect(tiered([{ minCustomers: "10", value: "15" }]).error).toBe("Each tier must pay more than the one before it");
    expect(tiered([{ minCustomers: "10", value: "30" }, { minCustomers: "10", value: "40" }]).error).toBe(
      "Each tier needs more paying customers than the one before it"
    );
    expect(tiered([{ minCustomers: "10", value: "130" }]).error).toBe("Each tier rate must be no more than 100");
    expect(
      tiered([
        { minCustomers: "1", value: "21" },
        { minCustomers: "2", value: "22" },
        { minCustomers: "3", value: "23" },
        { minCustomers: "4", value: "24" },
      ]).error
    ).toBe("A program can have up to 3 tiers");
  });
});

describe("rewardForSale", () => {
  beforeEach(clearReferralTables);
  afterAll(async () => {
    await clearReferralTables();
    await db.$disconnect();
  });

  async function setup() {
    const owner = await seedOwner();
    const merchant = await seedMerchant(owner.id);
    const { program, affiliate, click } = await seedReferral(merchant);
    await db.rewardTier.create({ data: { programId: program.id, minCustomers: 2, value: 30 } });
    const paidOn = async (clickId: string, status: "PENDING" | "PAYABLE" | "VOIDED" | "FLAGGED" | "PAID", livemode = true) =>
      db.commission.create({
        data: {
          merchantId: merchant.id,
          affiliateId: affiliate.id,
          clickId,
          paymentRef: crypto.randomUUID(),
          amount: 1,
          currency: "usd",
          status,
          livemode,
          payableAt: new Date(),
        },
      });
    const newClick = () =>
      db.click.create({
        data: { affiliateId: affiliate.id, programId: program.id, referralToken: crypto.randomUUID(), expiresAt: new Date(Date.now() + 1e9) },
      });
    return { program, affiliate, click, paidOn, newClick };
  }

  it("counts distinct referrals with a commission that is neither voided nor flagged, in the same mode", async () => {
    const { affiliate, click, paidOn, newClick } = await setup();
    await paidOn(click.id, "PENDING");
    await paidOn(click.id, "PAID");
    await paidOn((await newClick()).id, "VOIDED");
    await paidOn((await newClick()).id, "FLAGGED");
    await paidOn((await newClick()).id, "PENDING", false);
    expect(await paidCustomerCount(affiliate.id, true)).toBe(1);
    expect(await paidCustomerCount(affiliate.id, false)).toBe(1);
  });

  it("pays the tier once it is reached, and a custom rate over everything", async () => {
    const { program, affiliate, click, paidOn, newClick } = await setup();
    expect(await rewardForSale(affiliate, program, true)).toEqual({ kind: "PERCENTAGE", rate: 20 });
    await paidOn(click.id, "PENDING");
    await paidOn((await newClick()).id, "PAYABLE");
    expect(await rewardForSale(affiliate, program, true)).toEqual({ kind: "PERCENTAGE", rate: 30 });
    // Test mode sales do not lift a live tier.
    expect(await rewardForSale(affiliate, program, false)).toEqual({ kind: "PERCENTAGE", rate: 20 });

    const custom = await db.affiliate.update({ where: { id: affiliate.id }, data: { customCommissionRate: 15 } });
    expect(await rewardForSale(custom, program, true)).toEqual({ kind: "PERCENTAGE", rate: 15 });
  });

  it("reads a fixed program's tier as an amount in its currency", async () => {
    const { program, affiliate, click, paidOn, newClick } = await setup();
    const fixed: Program = await db.program.update({
      where: { id: program.id },
      data: { commissionType: "FIXED", fixedCommissionAmount: 10, fixedCommissionCurrency: "usd" },
    });
    expect(await rewardForSale(affiliate, fixed, true)).toEqual(usd10);
    await paidOn(click.id, "PENDING");
    await paidOn((await newClick()).id, "PENDING");
    expect(await rewardForSale(affiliate, fixed, true)).toEqual({ kind: "FIXED", amount: "30.00", currency: "usd" });
  });
});
