// Destructive: clears the referral tables. Runs against the scratch
// DATABASE_URL that test/setup.ts enforces, never the dev one.
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import type { Merchant } from "@prisma/client";
import type Stripe from "stripe";
import { db } from "@/lib/db";

// One-time Stripe sales only: the Session read for its tax, the PaymentIntent
// read twice (its charge for refunds, and its charge's balance transaction for
// the fee), and nothing else that costs a call.
const stripeStub = vi.hoisted(() => ({
  checkout: { sessions: { retrieve: vi.fn(async (_id: string, _params?: unknown): Promise<unknown> => undefined) } },
  paymentIntents: { retrieve: vi.fn(async (_id: string, _params?: unknown): Promise<unknown> => undefined) },
  customers: { retrieve: vi.fn(async () => ({ id: "cus_test", metadata: {} })) },
  disputes: { list: vi.fn(async () => ({ data: [] })) },
  invoicePayments: { list: vi.fn(async () => ({ data: [] })) },
  balanceTransactions: { list: vi.fn(async (_params?: unknown): Promise<unknown> => ({ data: [] })) },
}));
vi.mock("@/lib/payments/stripe/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/payments/stripe/client")>("@/lib/payments/stripe/client");
  return { ...actual, stripeClientFor: () => stripeStub as unknown as Stripe };
});
vi.mock("@/lib/payments/stripe/selfReferral", async () => {
  const actual = await vi.importActual<typeof import("@/lib/payments/stripe/selfReferral")>("@/lib/payments/stripe/selfReferral");
  return { ...actual, resolveBuyerFingerprint: vi.fn(async () => null), checkPaymentMethodOverlap: vi.fn(async () => null) };
});

import { commissionBase } from "@/lib/worker/commissionBase";
import { termsLine } from "@/lib/format";
import { stripeFeeAccess, stripePaymentFee } from "@/lib/payments/stripe/paymentFee";
import { handleCheckoutSessionCompleted } from "@/lib/payments/stripe/handlers/checkoutSessionCompleted";
import { handleChargeRefunded } from "@/lib/payments/stripe/handlers/chargeRefunded";
import { processPolarEvent } from "@/lib/payments/polar/dispatch";
import type { PolarOrder } from "@/lib/payments/polar/types";
import { REFERRAL_CLIENT_REFERENCE_PREFIX, REFERRAL_METADATA_KEY } from "@/lib/referral";
import { clearReferralTables, seedMerchant, seedOwner, seedReferral, stripeError } from "./referralFixtures";

describe("termsLine", () => {
  it("tells the affiliate a program earns after fees", () => {
    const terms = { rate: 30, durationType: "FOREVER" as const, durationMonths: null, attributionWindowDays: 60, holdingPeriodDays: 30 };
    expect(termsLine({ ...terms, afterFees: true }).split(" · ")[0]).toBe("30% of every payment after fees");
    expect(termsLine(terms).split(" · ")[0]).toBe("30% of every payment");
  });
});

describe("commissionBase", () => {
  it("is the sale itself when the program does not take off fees", () => {
    const base = commissionBase({ saleMinor: 10_000, currency: "usd", afterFees: false, fee: { feeMinor: 320, chargeMinor: 10_000 } });
    expect(base.baseMinor).toBe(10_000);
    expect(base.fields).toEqual({ afterFees: false, paymentFee: null, feeTakenOff: null });
  });

  it("takes the whole fee off a payment that is all sale", () => {
    const base = commissionBase({ saleMinor: 10_000, currency: "usd", afterFees: true, fee: { feeMinor: 320, chargeMinor: 10_000 } });
    expect(base.baseMinor).toBe(9_680);
    expect(base.fields.paymentFee?.toString()).toBe("3.2");
    expect(base.fields.feeTakenOff?.toString()).toBe("3.2");
  });

  it("takes off only the sale's share of a fee charged on tax too", () => {
    // 100.00 sale plus 20.00 tax: the fee on the tax is not the affiliate's.
    const base = commissionBase({ saleMinor: 10_000, currency: "usd", afterFees: true, fee: { feeMinor: 378, chargeMinor: 12_000 } });
    expect(base.baseMinor).toBe(10_000 - 315);
    expect(base.fields.paymentFee?.toString()).toBe("3.78");
    expect(base.fields.feeTakenOff?.toString()).toBe("3.15");
  });

  it("earns on the full sale and says so when no fee was reported", () => {
    for (const fee of [null, { feeMinor: 0, chargeMinor: 10_000 }]) {
      const base = commissionBase({ saleMinor: 10_000, currency: "usd", afterFees: true, fee });
      expect(base.baseMinor).toBe(10_000);
      expect(base.fields).toEqual({ afterFees: true, paymentFee: null, feeTakenOff: null });
    }
  });

  it("reads a zero-decimal currency's fee in its own units", () => {
    const base = commissionBase({ saleMinor: 5_000, currency: "jpy", afterFees: true, fee: { feeMinor: 180, chargeMinor: 5_000 } });
    expect(base.baseMinor).toBe(4_820);
    expect(base.fields.feeTakenOff?.toString()).toBe("180");
  });

  it("never takes off more than the sale", () => {
    const base = commissionBase({ saleMinor: 100, currency: "usd", afterFees: true, fee: { feeMinor: 500, chargeMinor: 100 } });
    expect(base.baseMinor).toBe(0);
  });
});

const NOW = new Date("2026-12-12T12:00:00Z");
const intentWith = (charge: Record<string, unknown> | null) => ({ id: "pi_1", latest_charge: charge });
const chargeWith = (transaction: unknown, createdAgoMs = 60_000) => ({
  id: "ch_1",
  amount: 10_000,
  amount_refunded: 0,
  disputed: false,
  status: "succeeded",
  created: Math.floor((NOW.getTime() - createdAgoMs) / 1000),
  balance_transaction: transaction,
});

describe("stripePaymentFee", () => {
  const read = () => stripePaymentFee(stripeStub as unknown as Stripe, "pi_1", "usd", NOW);

  it("reads the fee off the charge's balance transaction", async () => {
    stripeStub.paymentIntents.retrieve.mockResolvedValueOnce(intentWith(chargeWith({ currency: "usd", fee: 320 })));
    expect(await read()).toEqual({ feeMinor: 320, chargeMinor: 10_000 });
    expect(stripeStub.paymentIntents.retrieve).toHaveBeenLastCalledWith("pi_1", { expand: ["latest_charge.balance_transaction"] });
  });

  it("does not use a fee in another currency than the sale's", async () => {
    stripeStub.paymentIntents.retrieve.mockResolvedValueOnce(intentWith(chargeWith({ currency: "eur", fee: 300 })));
    expect(await read()).toBeNull();
  });

  it("waits for a balance transaction Stripe has not created yet, then stops waiting", async () => {
    stripeStub.paymentIntents.retrieve.mockResolvedValueOnce(intentWith(chargeWith(null)));
    await expect(read()).rejects.toThrow(/retried/);
    stripeStub.paymentIntents.retrieve.mockResolvedValueOnce(intentWith(chargeWith(null, 2 * 60 * 60 * 1000)));
    expect(await read()).toBeNull();
  });

  it("earns on the full sale when the key cannot read fees, and retries an outage", async () => {
    stripeStub.paymentIntents.retrieve.mockRejectedValueOnce(stripeError("StripePermissionError"));
    expect(await read()).toBeNull();
    stripeStub.paymentIntents.retrieve.mockRejectedValueOnce(stripeError("StripeConnectionError"));
    await expect(read()).rejects.toThrow(/retried/);
  });

  it("reads nothing without a payment", async () => {
    stripeStub.paymentIntents.retrieve.mockClear();
    expect(await stripePaymentFee(stripeStub as unknown as Stripe, null, "usd")).toBeNull();
    expect(stripeStub.paymentIntents.retrieve).not.toHaveBeenCalled();
  });
});

describe("stripeFeeAccess", () => {
  it("asks to replace a key that cannot read balance transactions", async () => {
    stripeStub.balanceTransactions.list.mockResolvedValueOnce({ data: [] });
    expect(await stripeFeeAccess(stripeStub as unknown as Stripe)).toEqual({ ok: true });
    stripeStub.balanceTransactions.list.mockRejectedValueOnce(stripeError("StripePermissionError"));
    expect(await stripeFeeAccess(stripeStub as unknown as Stripe)).toMatchObject({ ok: false, keyLacksPermission: true });
  });
});

describe("a program after fees", () => {
  let merchant: Merchant;
  let referral: Awaited<ReturnType<typeof seedReferral>>;
  let transaction: unknown;
  let refunded: number;

  beforeEach(async () => {
    await clearReferralTables();
    merchant = await seedMerchant((await seedOwner()).id);
    referral = await seedReferral(merchant);
    await db.program.update({ where: { id: referral.program.id }, data: { afterFees: true } });
    transaction = { currency: "usd", fee: 320 };
    refunded = 0;
    stripeStub.checkout.sessions.retrieve.mockImplementation(async (id: string) => ({
      ...session(id),
      total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 0, breakdown: { discounts: [], taxes: [] } },
      customer: { id: "cus_test", metadata: {} },
      invoice: null,
    }));
    stripeStub.paymentIntents.retrieve.mockImplementation(async (_id: string, params?: unknown) => {
      const expand = (params as { expand?: string[] } | undefined)?.expand ?? [];
      const charge = { ...chargeWith(expand.includes("latest_charge.balance_transaction") ? transaction : "txn_1", 0), created: Math.floor(Date.now() / 1000), amount_refunded: refunded };
      if (transaction instanceof Error && expand.includes("latest_charge.balance_transaction")) throw transaction;
      return intentWith(charge);
    });
  });

  afterAll(async () => {
    await clearReferralTables();
    await db.$disconnect();
  });

  function session(id = "cs_1"): Stripe.Checkout.Session {
    return {
      id,
      mode: "payment",
      payment_status: "paid",
      created: Math.floor(Date.now() / 1000),
      metadata: { [REFERRAL_METADATA_KEY]: referral.click.referralToken },
      customer: "cus_test",
      customer_details: { email: "buyer@example.com" },
      amount_total: 10_000,
      total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 0 },
      shipping_cost: null,
      currency: "usd",
      invoice: null,
      payment_intent: "pi_1",
      subscription: null,
      discounts: [],
      livemode: false,
    } as unknown as Stripe.Checkout.Session;
  }

  it("earns on the sale minus Stripe's fee, and records both", async () => {
    await handleCheckoutSessionCompleted(merchant, session());
    const row = await db.commission.findFirstOrThrow();
    // 20% of 96.80.
    expect(row.amount.toString()).toBe("19.36");
    expect(row.saleAmount?.toString()).toBe("100");
    expect(row.afterFees).toBe(true);
    expect(row.paymentFee?.toString()).toBe("3.2");
    expect(row.feeTakenOff?.toString()).toBe("3.2");
  });

  it("earns on the full sale, and says no fee was taken off, when the key cannot read fees", async () => {
    transaction = stripeError("StripePermissionError");
    await handleCheckoutSessionCompleted(merchant, session());
    const row = await db.commission.findFirstOrThrow();
    expect(row.amount.toString()).toBe("20");
    expect(row.afterFees).toBe(true);
    expect(row.feeTakenOff).toBeNull();
  });

  it("keeps the fee taken off when a refund prorates the commission, as Stripe keeps its fee", async () => {
    await handleCheckoutSessionCompleted(merchant, session());
    refunded = 5_000;
    await handleChargeRefunded(merchant, {
      id: "ch_1",
      object: "charge",
      amount: 10_000,
      amount_refunded: 5_000,
      payment_intent: "pi_1",
      invoice: null,
    } as unknown as Stripe.Charge);
    const row = await db.commission.findFirstOrThrow();
    // Half the after-fee commission, the same rule as any partial refund.
    expect(row.amount.toString()).toBe("9.68");
    expect(row.feeTakenOff?.toString()).toBe("3.2");
  });

  it("does not read the fee for a program that does not take it off", async () => {
    await db.program.update({ where: { id: referral.program.id }, data: { afterFees: false } });
    await handleCheckoutSessionCompleted(merchant, session());
    const row = await db.commission.findFirstOrThrow();
    expect(row.amount.toString()).toBe("20");
    expect(row.afterFees).toBe(false);
    const expansions = stripeStub.paymentIntents.retrieve.mock.calls.map((call) => JSON.stringify(call[1]));
    expect(expansions.some((e) => e.includes("balance_transaction"))).toBe(false);
  });
});

describe("a Polar program after fees", () => {
  let merchant: Merchant;
  let referral: Awaited<ReturnType<typeof seedReferral>>;

  beforeEach(async () => {
    await db.webhookEvent.deleteMany();
    await clearReferralTables();
    const owner = await seedOwner();
    merchant = await db.merchant.create({
      data: {
        slug: crypto.randomUUID(),
        ownerId: owner.id,
        name: "Product",
        domain: `${crypto.randomUUID()}.example.com`,
        websiteUrl: "https://product.example.com",
        paymentProvider: "POLAR",
        paymentKeyEnc: "x",
      },
    });
    referral = await seedReferral(merchant);
    await db.program.update({ where: { id: referral.program.id }, data: { afterFees: true } });
  });

  function order(overrides: Partial<PolarOrder>): PolarOrder {
    return {
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
      billing_reason: "purchase",
      net_amount: 10_000,
      total_amount: 10_000,
      refunded_amount: 0,
      currency: "usd",
      subscription_id: null,
      product_id: "prod_a",
      metadata: { reference_id: `${REFERRAL_CLIENT_REFERENCE_PREFIX}${referral.click.referralToken}` },
      customer: { email: "buyer@example.com", metadata: {} },
      subscription: null,
      ...overrides,
    };
  }

  it("takes off the platform fee when the order reports one in its own currency", async () => {
    await processPolarEvent(merchant, { type: "order.paid", data: order({ platform_fee_amount: 450, platform_fee_currency: "usd" }) });
    const row = await db.commission.findFirstOrThrow();
    expect(row.amount.toString()).toBe("19.1");
    expect(row.feeTakenOff?.toString()).toBe("4.5");
  });

  it("earns on the full sale when the order reports no fee yet, or one in another currency", async () => {
    await processPolarEvent(merchant, { type: "order.paid", data: order({ platform_fee_amount: 0, platform_fee_currency: null }) });
    await processPolarEvent(merchant, { type: "order.paid", data: order({ currency: "eur", platform_fee_amount: 450, platform_fee_currency: "usd" }) });
    const rows = await db.commission.findMany();
    expect(rows.map((r) => r.amount.toString())).toEqual(["20", "20"]);
    expect(rows.every((r) => r.afterFees && r.feeTakenOff === null)).toBe(true);
  });
});
