// Destructive: clears Commission / Click / AffiliatePromoCode / Affiliate /
// Program / Merchant / Owner. Runs against the scratch DATABASE_URL that
// test/setup.ts enforces, never the dev one.
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import type Stripe from "stripe";

import { db } from "@/lib/db";

// Finding a code by its text, creating one, and turning one off.
const stripeStub = vi.hoisted(() => ({
  promotionCodes: {
    list: vi.fn(async (_params: unknown): Promise<unknown> => ({ data: [] })),
    create: vi.fn(async (params: { code: string }, _opts?: unknown): Promise<unknown> => ({ id: `promo_${params.code}`, code: params.code })),
    update: vi.fn(async (_id: string, _params: unknown): Promise<unknown> => ({})),
  },
}));
vi.mock("@/lib/payments/stripe/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/payments/stripe/client")>("@/lib/payments/stripe/client");
  return { ...actual, stripeClientFor: () => stripeStub as unknown as Stripe };
});

import {
  addPromoCode,
  claimPromoCode,
  issuePromoCode,
  listPromoCodes,
  listPromoCodesWithStats,
  linkDiscountFor,
  linkDiscountWithin,
  linkDiscountNow,
  promoCodeOffer,
  resetLinkCodeFailures,
  turnOffPromoCode,
  MAX_PROMO_CODES_PER_AFFILIATE,
} from "@/lib/promoCode";
import { listAffiliateCommissions, listAffiliatesForMerchant } from "@/lib/affiliate";
import { listCommissions } from "@/lib/commission";
import { getTrackingStatus } from "@/lib/tracking";

async function clearAll() {
  await db.commission.deleteMany();
  await db.payout.deleteMany();
  await db.referredSubscription.deleteMany();
  await db.click.deleteMany();
  await db.affiliatePromoCode.deleteMany();
  await db.affiliateLink.deleteMany();
  await db.affiliate.deleteMany();
  await db.program.deleteMany();
  await db.merchant.deleteMany();
  await db.owner.deleteMany();
}

function found(...codes: { id: string; code: string }[]) {
  stripeStub.promotionCodes.list.mockResolvedValueOnce({ data: codes });
}

describe("promo codes", () => {
  let ownerId: string;
  let merchantId: string;
  let programId: string;
  let aliceId: string;
  let bobId: string;

  beforeEach(async () => {
    await clearAll();
    stripeStub.promotionCodes.list.mockReset();
    stripeStub.promotionCodes.list.mockResolvedValue({ data: [] });
    stripeStub.promotionCodes.create.mockClear();
    stripeStub.promotionCodes.update.mockReset();
    stripeStub.promotionCodes.update.mockResolvedValue({});

    const owner = await db.owner.create({ data: { email: `owner-${crypto.randomUUID()}@example.com`, passwordHash: "x" } });
    ownerId = owner.id;
    const merchant = await db.merchant.create({
      data: {
        slug: crypto.randomUUID(),
        ownerId,
        name: "InstantGradient",
        domain: `${crypto.randomUUID()}.example.com`,
        websiteUrl: "https://instantgradient.com",
        paymentKeyEnc: "x",
      },
    });
    merchantId = merchant.id;
    const program = await db.program.create({
      data: {
        slug: crypto.randomUUID(),
        merchantId,
        name: "Standard",
        defaultCommissionRate: 20,
        commissionDurationType: "FOREVER",
        attributionWindowDays: 60,
        holdingPeriodDays: 30,
      },
    });
    programId = program.id;
    const affiliate = (email: string) =>
      db.affiliate.create({
        data: {
          merchantId,
          programId: program.id,
          email,
          links: { create: { code: `${email.split("@")[0]}-${crypto.randomUUID().slice(0, 8)}`, isPrimary: true } },
        },
      });
    aliceId = (await affiliate("alice@example.com")).id;
    bobId = (await affiliate("bob@example.com")).id;
  });

  afterAll(async () => {
    await clearAll();
    await db.$disconnect();
  });

  it("stores the code Stripe finds by its text, under Stripe's id and spelling", async () => {
    found({ id: "promo_1", code: "ALICE20" });

    expect(await addPromoCode(ownerId, merchantId, aliceId, "  alice20 ")).toEqual({ ok: true });

    expect(stripeStub.promotionCodes.list).toHaveBeenCalledWith({ code: "alice20", active: true, limit: 2 });
    const row = await db.affiliatePromoCode.findFirstOrThrow();
    expect(row).toMatchObject({ merchantId, affiliateId: aliceId, promoCodeRef: "promo_1", code: "ALICE20" });
    expect(row.issued).toBe(false);
    expect(await listPromoCodes(aliceId)).toEqual([{ id: row.id, code: "ALICE20", discountLabel: null }]);
  });

  it("refuses a code Stripe has no active match for", async () => {
    expect(await addPromoCode(ownerId, merchantId, aliceId, "NOPE")).toEqual({
      ok: false,
      error: "No active promotion code with that text in Stripe",
    });
    expect(await db.affiliatePromoCode.count()).toBe(0);
  });

  it("refuses text shared by more than one code", async () => {
    found({ id: "promo_1", code: "VIP" }, { id: "promo_2", code: "VIP" });

    const result = await addPromoCode(ownerId, merchantId, aliceId, "VIP");

    expect(result).toEqual({ ok: false, error: "More than one promotion code in Stripe uses that text" });
  });

  it("refuses a code another affiliate already has", async () => {
    found({ id: "promo_1", code: "ALICE20" });
    await addPromoCode(ownerId, merchantId, aliceId, "ALICE20");
    found({ id: "promo_1", code: "ALICE20" });

    const result = await addPromoCode(ownerId, merchantId, bobId, "ALICE20");

    expect(result).toEqual({ ok: false, error: "That code already belongs to an affiliate" });
    expect(await db.affiliatePromoCode.count()).toBe(1);
  });

  it("sends the owner to replace a key that cannot read promotion codes", async () => {
    stripeStub.promotionCodes.list.mockRejectedValueOnce(
      Object.assign(new Error("no"), { type: "StripePermissionError", statusCode: 403 })
    );

    const result = await addPromoCode(ownerId, merchantId, aliceId, "ALICE20");

    expect(result).toEqual({ ok: false, error: "Your Stripe key can't read promotion codes.", keyLacksPermission: true });
  });

  it("asks to try again when Stripe is down", async () => {
    stripeStub.promotionCodes.list.mockRejectedValueOnce(Object.assign(new Error("down"), { type: "StripeConnectionError" }));

    expect(await addPromoCode(ownerId, merchantId, aliceId, "ALICE20")).toEqual({
      ok: false,
      error: "Stripe could not be reached. Try again.",
    });
  });

  it("refuses an empty code without asking Stripe", async () => {
    expect(await addPromoCode(ownerId, merchantId, aliceId, "   ")).toEqual({ ok: false, error: "Enter a code" });
    expect(stripeStub.promotionCodes.list).not.toHaveBeenCalled();
  });

  it("refuses another owner's affiliate", async () => {
    const other = await db.owner.create({ data: { email: `other-${crypto.randomUUID()}@example.com`, passwordHash: "x" } });

    expect(await addPromoCode(other.id, merchantId, aliceId, "ALICE20")).toEqual({ ok: false, error: "Affiliate not found" });
    expect(stripeStub.promotionCodes.list).not.toHaveBeenCalled();
  });

  it(`stops at ${MAX_PROMO_CODES_PER_AFFILIATE} codes per affiliate`, async () => {
    await db.affiliatePromoCode.createMany({
      data: Array.from({ length: MAX_PROMO_CODES_PER_AFFILIATE }, (_, i) => ({
        merchantId,
        affiliateId: aliceId,
        promoCodeRef: `promo_${i}`,
        code: `CODE${i}`,
      })),
    });

    const result = await addPromoCode(ownerId, merchantId, aliceId, "ONEMORE");

    expect(result.ok).toBe(false);
    expect(stripeStub.promotionCodes.list).not.toHaveBeenCalled();
  });

  it("turns off a linked code without touching Stripe, and keeps the sales it brought", async () => {
    const code = await db.affiliatePromoCode.create({
      data: { merchantId, affiliateId: aliceId, promoCodeRef: "promo_1", code: "ALICE20" },
    });
    const sale = await db.click.create({
      data: {
        affiliateId: aliceId,
        programId,
        referralToken: crypto.randomUUID(),
        expiresAt: new Date(),
        promoCodeId: code.id,
        promoCheckoutRef: "cs_1",
      },
    });

    expect(await turnOffPromoCode(ownerId, merchantId, aliceId, code.id)).toEqual({ ok: true });

    expect(stripeStub.promotionCodes.update).not.toHaveBeenCalled();
    expect((await db.affiliatePromoCode.findUniqueOrThrow({ where: { id: code.id } })).disabledAt).not.toBeNull();
    expect(await listPromoCodes(aliceId)).toEqual([]);
    expect(await db.click.findUniqueOrThrow({ where: { id: sale.id } })).toMatchObject({ promoCodeId: code.id });
  });

  it("leaves a code sale's click out of click counts and tracking", async () => {
    await db.click.create({
      data: { affiliateId: aliceId, programId, referralToken: crypto.randomUUID(), expiresAt: new Date(), promoCheckoutRef: "cs_1" },
    });

    const { rows } = await listAffiliatesForMerchant(
      ownerId,
      merchantId,
      { programId: null, query: null },
      { page: 1, pageSize: 25 }
    );
    expect(rows.find((r) => r.id === aliceId)?.clicks).toBe(0);
    expect(await getTrackingStatus(merchantId)).toBe("not-started");
  });

  it("names the code, not a click or a link, on a code sale's commission", async () => {
    const code = await db.affiliatePromoCode.create({
      data: { merchantId, affiliateId: aliceId, promoCodeRef: "promo_1", code: "ALICE20" },
    });
    const sale = await db.click.create({
      data: {
        affiliateId: aliceId,
        programId,
        referralToken: crypto.randomUUID(),
        expiresAt: new Date(),
        promoCodeId: code.id,
        promoCheckoutRef: "cs_1",
      },
    });
    await db.commission.create({
      data: {
        merchantId,
        affiliateId: aliceId,
        clickId: sale.id,
        paymentRef: "pi_1",
        amount: 10,
        currency: "usd",
        payableAt: new Date(),
      },
    });
    const owners = () =>
      listCommissions(ownerId, merchantId, { status: null, affiliateId: null, currency: null, query: null }, { page: 1, pageSize: 25 });

    expect((await listAffiliateCommissions(aliceId, { page: 1, pageSize: 25 })).rows[0]).toMatchObject({
      linkCode: null,
      promoCode: "ALICE20",
    });
    expect((await owners()).rows[0].promoCode).toEqual({ code: "ALICE20" });

    // Turned off since: still named, it is still the code that made the sale.
    await turnOffPromoCode(ownerId, merchantId, aliceId, code.id);
    expect((await owners()).rows[0].promoCode).toEqual({ code: "ALICE20" });
  });

  it("counts each code's sales and earnings the way a link's are", async () => {
    const first = await db.affiliatePromoCode.create({
      data: { merchantId, affiliateId: aliceId, promoCodeRef: "promo_0", code: "ALICE20", createdAt: new Date(Date.now() - 1000) },
    });
    const second = await db.affiliatePromoCode.create({
      data: { merchantId, affiliateId: aliceId, promoCodeRef: "promo_1", code: "ALICE50" },
    });
    const sale = async (codeId: string, ref: string, amount: number, currency: string, status: "PENDING" | "VOIDED") => {
      const click = await db.click.create({
        data: { affiliateId: aliceId, programId, referralToken: crypto.randomUUID(), expiresAt: new Date(), promoCodeId: codeId, promoCheckoutRef: `cs_${ref}` },
      });
      await db.commission.create({
        data: { merchantId, affiliateId: aliceId, clickId: click.id, paymentRef: ref, amount, currency, status, payableAt: new Date() },
      });
    };
    await sale(first.id, "pi_1", 10, "usd", "PENDING");
    await sale(first.id, "pi_2", 5, "eur", "PENDING");
    // Refunded: neither a sale nor earned.
    await sale(first.id, "pi_3", 99, "usd", "VOIDED");

    expect(await listPromoCodesWithStats(aliceId)).toEqual([
      {
        id: first.id,
        code: "ALICE20",
        discountLabel: null,
        issued: false,
        off: false,
        conversions: 2,
        earned: [
          { currency: "eur", total: "5.00" },
          { currency: "usd", total: "10.00" },
        ],
      },
      { id: second.id, code: "ALICE50", discountLabel: null, issued: false, off: false, conversions: 0, earned: [] },
    ]);

    // Turned off: still listed with what it earned, after the live ones.
    await turnOffPromoCode(ownerId, merchantId, aliceId, first.id);
    expect((await listPromoCodesWithStats(aliceId)).map((c) => [c.code, c.off, c.conversions])).toEqual([
      ["ALICE50", false, 0],
      ["ALICE20", true, 2],
    ]);
  });

  describe("issued from the program's discount", () => {
    const giveDiscount = () =>
      db.program.update({ where: { id: programId }, data: { discountRef: "coupon_20", discountLabel: "20% off for 3 months" } });

    beforeEach(giveDiscount);

    it("creates the affiliate's code in Stripe from the coupon, for new customers only", async () => {
      expect(await claimPromoCode(aliceId, " alice20 ")).toEqual({ ok: true });

      expect(stripeStub.promotionCodes.list).toHaveBeenCalledWith({ code: "ALICE20", active: true, limit: 2 });
      expect(stripeStub.promotionCodes.create).toHaveBeenCalledWith(
        {
          promotion: { type: "coupon", coupon: "coupon_20" },
          code: "ALICE20",
          restrictions: { first_time_transaction: true },
          metadata: { supaffi_affiliate_id: aliceId },
        },
        { idempotencyKey: `supaffi-promo:${aliceId}:0:ALICE20` }
      );
      const row = await db.affiliatePromoCode.findFirstOrThrow();
      expect(row).toMatchObject({
        affiliateId: aliceId,
        promoCodeRef: "promo_ALICE20",
        code: "ALICE20",
        issued: true,
        discountLabel: "20% off for 3 months",
        disabledAt: null,
      });
      expect(await promoCodeOffer(aliceId)).toEqual({ kind: "code", code: "ALICE20", discountLabel: "20% off for 3 months", throughLinks: null });
    });

    it("offers a claim, named after the affiliate's link, until there is a code", async () => {
      const offer = await promoCodeOffer(aliceId);
      expect(offer).toEqual({ kind: "claim", suggested: expect.stringMatching(/^ALICE[A-Z0-9]+20$/), discountLabel: "20% off for 3 months", throughLinks: null });
    });

    it("offers nothing when the program has no discount", async () => {
      await db.program.update({ where: { id: programId }, data: { discountRef: null, discountLabel: null } });

      expect(await promoCodeOffer(aliceId)).toBeNull();
      expect(await claimPromoCode(aliceId, "ALICE20")).toEqual({ ok: false, error: "This program has no discount" });
      expect(stripeStub.promotionCodes.create).not.toHaveBeenCalled();
    });

    it("refuses a name Stripe already has, without creating anything", async () => {
      found({ id: "promo_other", code: "ALICE20" });

      expect(await claimPromoCode(aliceId, "ALICE20")).toEqual({ ok: false, error: "That code is taken" });
      expect(stripeStub.promotionCodes.create).not.toHaveBeenCalled();
    });

    it("refuses a name that is not 3 to 20 letters or numbers", async () => {
      expect(await claimPromoCode(aliceId, "A1")).toEqual({ ok: false, error: "Use 3 to 20 letters or numbers" });
      expect(await claimPromoCode(aliceId, "ALICE-20")).toEqual({ ok: false, error: "Use 3 to 20 letters or numbers" });
      expect(stripeStub.promotionCodes.list).not.toHaveBeenCalled();
    });

    it("gives one live code per affiliate", async () => {
      await claimPromoCode(aliceId, "ALICE20");

      expect(await claimPromoCode(aliceId, "ALICE30")).toEqual({ ok: false, error: "There is already a code" });
      expect(stripeStub.promotionCodes.create).toHaveBeenCalledTimes(1);
    });

    it("says the key needs replacing, whether it cannot read codes or only cannot create them", async () => {
      const invalid = () => Object.assign(new Error("no"), { type: "StripeInvalidRequestError", statusCode: 400 });
      stripeStub.promotionCodes.list.mockRejectedValueOnce(invalid());
      expect(await claimPromoCode(aliceId, "ALICE20")).toEqual({
        ok: false,
        error: "Your Stripe key can't create promo codes.",
        keyLacksPermission: true,
      });

      stripeStub.promotionCodes.create.mockRejectedValueOnce(invalid());
      expect(await claimPromoCode(aliceId, "ALICE20")).toMatchObject({ ok: false, keyLacksPermission: true });
      expect(await db.affiliatePromoCode.count()).toBe(0);
    });

    it("lets the owner make it for the affiliate, and only for their own", async () => {
      const other = await db.owner.create({ data: { email: `other-${crypto.randomUUID()}@example.com`, passwordHash: "x" } });
      expect(await issuePromoCode(other.id, merchantId, aliceId, "ALICE20")).toEqual({ ok: false, error: "Affiliate not found" });

      expect(await issuePromoCode(ownerId, merchantId, aliceId, "ALICE20")).toEqual({ ok: true });
      expect((await db.affiliatePromoCode.findFirstOrThrow()).issued).toBe(true);
    });

    it("turns an issued code off in Stripe, then lets the affiliate claim a new one", async () => {
      await claimPromoCode(aliceId, "ALICE20");
      const code = await db.affiliatePromoCode.findFirstOrThrow();

      expect(await turnOffPromoCode(ownerId, merchantId, aliceId, code.id)).toEqual({ ok: true });

      expect(stripeStub.promotionCodes.update).toHaveBeenCalledWith("promo_ALICE20", { active: false });
      expect(await promoCodeOffer(aliceId)).toMatchObject({ kind: "claim" });
      expect(await claimPromoCode(aliceId, "ALICE21")).toEqual({ ok: true });
      // A new idempotency key: the first code counts.
      expect(stripeStub.promotionCodes.create).toHaveBeenLastCalledWith(expect.anything(), {
        idempotencyKey: `supaffi-promo:${aliceId}:1:ALICE21`,
      });
    });

    it("never brings a turned off code's text back", async () => {
      const first = await promoCodeOffer(aliceId);
      if (first?.kind !== "claim") throw new Error("expected a claim");
      await claimPromoCode(aliceId, first.suggested);
      const code = await db.affiliatePromoCode.findFirstOrThrow();
      await turnOffPromoCode(ownerId, merchantId, aliceId, code.id);

      expect(await promoCodeOffer(aliceId)).toMatchObject({ kind: "claim", suggested: first.suggested.slice(0, -"20".length) });
      expect(await claimPromoCode(aliceId, first.suggested.toLowerCase())).toEqual({ ok: false, error: "That code is taken" });
    });

    it("leaves an issued code on when Stripe cannot turn it off", async () => {
      await claimPromoCode(aliceId, "ALICE20");
      const code = await db.affiliatePromoCode.findFirstOrThrow();
      stripeStub.promotionCodes.update.mockRejectedValueOnce(Object.assign(new Error("down"), { type: "StripeConnectionError" }));

      expect(await turnOffPromoCode(ownerId, merchantId, aliceId, code.id)).toEqual({
        ok: false,
        error: "Stripe could not be reached. Try again.",
      });
      expect((await db.affiliatePromoCode.findFirstOrThrow()).disabledAt).toBeNull();
    });

    describe("applied through links", () => {
      const applyThroughLinks = (data: { discountBanner?: boolean } = {}) =>
        db.program.update({ where: { id: programId }, data: { linkDiscount: true, ...data } });
      const suggested = async () => {
        const offer = await promoCodeOffer(aliceId);
        if (offer?.kind !== "claim") throw new Error("expected a claim");
        return offer.suggested;
      };

      beforeEach(async () => {
        resetLinkCodeFailures();
        await applyThroughLinks();
      });

      it("carries nothing when the program does not apply its discount through links", async () => {
        await db.program.update({ where: { id: programId }, data: { linkDiscount: false } });

        expect(await linkDiscountFor(aliceId)).toBeNull();
        expect(stripeStub.promotionCodes.list).not.toHaveBeenCalled();
      });

      it("carries nothing when the program has no discount, even if it was set to apply one", async () => {
        await db.program.update({ where: { id: programId }, data: { discountRef: null, discountLabel: null } });

        expect(await linkDiscountFor(aliceId)).toBeNull();
        expect(stripeStub.promotionCodes.create).not.toHaveBeenCalled();
      });

      it("carries the affiliate's live code, without asking Stripe", async () => {
        await applyThroughLinks({ discountBanner: true });
        await db.affiliate.update({ where: { id: aliceId }, data: { name: "  Alice   Martin " } });
        await claimPromoCode(aliceId, "ALICE20");
        stripeStub.promotionCodes.list.mockClear();
        stripeStub.promotionCodes.create.mockClear();

        expect(await linkDiscountFor(aliceId)).toEqual({
          code: "ALICE20",
          ref: "promo_ALICE20",
          label: "20% off for 3 months",
          name: "Alice",
          banner: true,
          // Stripe codes Supaffi makes are for a first purchase only.
          newCustomersOnly: true,
        });
        expect(stripeStub.promotionCodes.list).not.toHaveBeenCalled();
        expect(stripeStub.promotionCodes.create).not.toHaveBeenCalled();
      });

      it("hands out no name when the program shows no banner", async () => {
        await db.affiliate.update({ where: { id: aliceId }, data: { name: "Alice" } });
        await claimPromoCode(aliceId, "ALICE20");

        expect(await linkDiscountFor(aliceId)).toMatchObject({ code: "ALICE20", name: null, banner: false });
      });

      it("makes no new code once the Owner turned the affiliate's code off", async () => {
        await claimPromoCode(aliceId, "ALICE20");
        const code = await db.affiliatePromoCode.findFirstOrThrow();
        expect(await turnOffPromoCode(ownerId, merchantId, aliceId, code.id)).toEqual({ ok: true });
        stripeStub.promotionCodes.create.mockClear();

        expect(await linkDiscountFor(aliceId)).toBeNull();
        expect(stripeStub.promotionCodes.create).not.toHaveBeenCalled();
        expect(await db.affiliatePromoCode.count({ where: { affiliateId: aliceId } })).toBe(1);
      });

      it("says what the code itself gives, when the program's discount changed after it was made", async () => {
        await claimPromoCode(aliceId, "ALICE20");
        await db.program.update({ where: { id: programId }, data: { discountRef: "coupon_30", discountLabel: "30% off forever" } });

        expect(await linkDiscountFor(aliceId)).toMatchObject({ code: "ALICE20", label: "20% off for 3 months" });
      });

      it("says from the database alone whether a code is there, still to be made, or not to be had", async () => {
        expect(await linkDiscountNow(aliceId)).toBe("pending");
        expect(stripeStub.promotionCodes.create).not.toHaveBeenCalled();
        await claimPromoCode(aliceId, "ALICE20");
        expect(await linkDiscountNow(aliceId)).toMatchObject({ code: "ALICE20" });
        const code = await db.affiliatePromoCode.findFirstOrThrow();
        await turnOffPromoCode(ownerId, merchantId, aliceId, code.id);
        expect(await linkDiscountNow(aliceId)).toBeNull();
      });

      it("tells the affiliate their code goes on their links, and with the banner", async () => {
        await claimPromoCode(aliceId, "ALICE20");
        expect(await promoCodeOffer(aliceId)).toMatchObject({ throughLinks: "links" });
        await applyThroughLinks({ discountBanner: true });
        expect(await promoCodeOffer(aliceId)).toMatchObject({ throughLinks: "banner" });
      });

      it("makes a code under the suggested name for an affiliate who has none", async () => {
        const name = await suggested();

        const discount = await linkDiscountFor(aliceId);

        expect(discount).toEqual({ code: name, ref: `promo_${name}`, label: "20% off for 3 months", name: null, banner: false, newCustomersOnly: true });
        expect(stripeStub.promotionCodes.create).toHaveBeenCalledTimes(1);
        expect(await db.affiliatePromoCode.findFirstOrThrow()).toMatchObject({ affiliateId: aliceId, code: name, issued: true });
        expect(await promoCodeOffer(aliceId)).toEqual({ kind: "code", code: name, discountLabel: "20% off for 3 months", throughLinks: "links" });
      });

      it("makes an issued code even when the affiliate has a linked one, which may be another deal", async () => {
        const name = await suggested();
        found({ id: "promo_deal", code: "ALICEVIP" });
        await addPromoCode(ownerId, merchantId, aliceId, "ALICEVIP");

        expect(await linkDiscountFor(aliceId)).toMatchObject({ code: name, ref: `promo_${name}` });
      });

      it("moves to the next name when Stripe already has the first", async () => {
        const first = await suggested();
        found({ id: "promo_someone", code: first });

        const discount = await linkDiscountFor(aliceId);

        expect(discount?.code).not.toBe(first);
        expect(discount?.code).toMatch(/^ALICE/);
        expect(stripeStub.promotionCodes.create).toHaveBeenCalledTimes(1);
      });

      it("passes the banner setting through", async () => {
        await applyThroughLinks({ discountBanner: true });

        expect(await linkDiscountFor(aliceId)).toMatchObject({ banner: true });
      });

      it("makes one code when several visitors arrive at once", async () => {
        const results = await Promise.all([linkDiscountFor(aliceId), linkDiscountFor(aliceId), linkDiscountFor(aliceId)]);

        expect(new Set(results.map((r) => r?.code)).size).toBe(1);
        expect(results[0]).not.toBeNull();
        expect(stripeStub.promotionCodes.create).toHaveBeenCalledTimes(1);
        expect(await db.affiliatePromoCode.count({ where: { affiliateId: aliceId } })).toBe(1);
      });

      it("keeps one row when two claims get the same code back from Stripe", async () => {
        // Another process making the same claim stores it while this one waits
        // on Stripe, whose idempotency key then hands back that same code.
        stripeStub.promotionCodes.create.mockImplementationOnce(async (params: { code: string }) => {
          await db.affiliatePromoCode.create({
            data: { merchantId, affiliateId: aliceId, promoCodeRef: `promo_${params.code}`, code: params.code, issued: true },
          });
          return { id: `promo_${params.code}`, code: params.code };
        });

        expect(await claimPromoCode(aliceId, "ALICE20")).toEqual({ ok: true });
        expect(await db.affiliatePromoCode.count()).toBe(1);
      });

      it("carries nothing when the code cannot be made, and does not ask Stripe again for a while", async () => {
        const invalid = () => Object.assign(new Error("no"), { type: "StripeInvalidRequestError", statusCode: 400 });
        stripeStub.promotionCodes.list.mockRejectedValue(invalid());
        const now = Date.now();

        expect(await linkDiscountFor(aliceId, now)).toBeNull();
        const calls = stripeStub.promotionCodes.list.mock.calls.length;
        expect(await linkDiscountFor(aliceId, now + 60_000)).toBeNull();
        expect(stripeStub.promotionCodes.list.mock.calls.length).toBe(calls);

        stripeStub.promotionCodes.list.mockReset();
        stripeStub.promotionCodes.list.mockResolvedValue({ data: [] });
        expect(await linkDiscountFor(aliceId, now + 11 * 60_000)).not.toBeNull();
      });

      it("stops after a few taken names, rather than calling Stripe for every one", async () => {
        stripeStub.promotionCodes.list.mockImplementation(async (params: unknown) => {
          const { code } = params as { code: string };
          return { data: [{ id: `promo_other_${code}`, code }] };
        });

        expect(await linkDiscountFor(aliceId)).toBeNull();
        expect(stripeStub.promotionCodes.list).toHaveBeenCalledTimes(3);
        expect(stripeStub.promotionCodes.create).not.toHaveBeenCalled();
      });

      it("greets by a first name only when it reads as one", async () => {
        await applyThroughLinks({ discountBanner: true });
        await claimPromoCode(aliceId, "ALICE20");
        for (const [name, shown] of [
          ["Anne-Marie Dupont", "Anne-Marie"],
          ["Zoë", "Zoë"],
          ["O'Neil", "O'Neil"],
          ["FREE-MONEY-AT-SCAM.EXAMPLE", null],
          ["click.here", null],
          ["Bob1", null],
          ["x".repeat(21), null],
          ["", null],
        ] as const) {
          await db.affiliate.update({ where: { id: aliceId }, data: { name } });
          expect((await linkDiscountFor(aliceId))?.name).toBe(shown);
        }
      });

      it("adopts the affiliate's own code Stripe already has, rather than calling the name taken", async () => {
        // A create whose row was never saved: Stripe holds the code, tagged with them.
        const name = await suggested();
        found({ id: "promo_lost", code: name, metadata: { supaffi_affiliate_id: aliceId } } as never);

        expect(await linkDiscountFor(aliceId)).toMatchObject({ code: name, ref: "promo_lost" });
        expect(stripeStub.promotionCodes.create).not.toHaveBeenCalled();
      });

      it("stops when the name is taken by the affiliate's own code, made meanwhile elsewhere", async () => {
        const name = await suggested();
        stripeStub.promotionCodes.list.mockImplementationOnce(async () => {
          await db.affiliatePromoCode.create({
            data: { merchantId, affiliateId: aliceId, promoCodeRef: "promo_elsewhere", code: name, issued: true, discountLabel: "20% off for 3 months" },
          });
          return { data: [{ id: "promo_elsewhere", code: name, metadata: {} }] };
        });

        expect(await linkDiscountFor(aliceId)).toMatchObject({ code: name, ref: "promo_elsewhere" });
        expect(stripeStub.promotionCodes.create).not.toHaveBeenCalled();
        expect(await db.affiliatePromoCode.count({ where: { affiliateId: aliceId } })).toBe(1);
      });

      it("answers a waiting visitor without the code when Stripe is slow, and finishes it for the next", async () => {
        let release: () => void = () => {};
        stripeStub.promotionCodes.list.mockImplementationOnce(
          () => new Promise((resolve) => (release = () => resolve({ data: [] })))
        );

        // Could not tell in time, which is not the same as no discount.
        expect(await linkDiscountWithin(aliceId, 50)).toBeUndefined();
        release();
        await expect.poll(() => db.affiliatePromoCode.count({ where: { affiliateId: aliceId } })).toBe(1);
        expect(await linkDiscountWithin(aliceId, 50)).not.toBeNull();
      });

      it("answers without the code when looking it up fails outright", async () => {
        const spy = vi.spyOn(db.affiliate, "findUnique").mockRejectedValueOnce(new Error("database gone"));
        const log = vi.spyOn(console, "error").mockImplementation(() => {});

        expect(await linkDiscountWithin(aliceId)).toBeUndefined();
        expect(log).toHaveBeenCalledWith(expect.stringContaining("database gone"));
        spy.mockRestore();
        log.mockRestore();
      });

      it("only makes a code for a program that has its discount", async () => {
        await db.program.update({ where: { id: programId }, data: { discountRef: null } });

        expect(await linkDiscountFor(bobId)).toBeNull();
        expect(await db.affiliatePromoCode.count()).toBe(0);
      });
    });
  });
});
