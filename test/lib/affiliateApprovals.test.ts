// Applications and sales review: affiliates waiting for approval, and sales
// held for a reason other than a self referral.
//
// Destructive: clears Email / promo codes / Commission / Click / Affiliate /
// Program / Merchant / Owner. Runs against the scratch DATABASE_URL that
// test/setup.ts enforces.
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { db } from "@/lib/db";
import { encrypt } from "@/lib/crypto";
import {
  createAffiliate,
  decideAffiliate,
  getAffiliateSignals,
  listAffiliatesForMerchant,
} from "@/lib/affiliate";
import { claimPromoCode, linkDiscountNow } from "@/lib/promoCode";
import { confirmCommissionFraud } from "@/lib/commission";
import { flagReasonText, isSelfReferralFlag, voidReasonText } from "@/lib/commissionReason";
import { isDisposableEmail } from "@/lib/disposableDomains";
import { heldSaleReason } from "@/lib/worker/heldSale";
import { createCommissionUnlessSelfReferral } from "@/lib/worker/recordCommission";
import { listProgramsForMerchant } from "@/lib/program";
import { clearReferralTables, seedMerchant, seedOwner, seedReferral } from "./worker/referralFixtures";

process.env.MASTER_ENCRYPTION_KEY ??= "0".repeat(64);

const DAY = 24 * 60 * 60 * 1000;

async function clearAll() {
  await db.email.deleteMany();
  await db.affiliatePromoCode.deleteMany();
  await clearReferralTables();
}

async function productWithMail() {
  const owner = await seedOwner();
  const merchant = await db.merchant.update({
    where: { id: (await seedMerchant(owner.id)).id },
    data: { smtpHost: "smtp.example.com", smtpPort: 587, smtpUser: "u", smtpPasswordEnc: encrypt("p"), mailFrom: "hi@example.com" },
  });
  return { owner, merchant };
}

function sale(merchantId: string, affiliateId: string, clickId: string, ref: string, flagReason: string | null = null) {
  return createCommissionUnlessSelfReferral({
    data: {
      merchantId,
      affiliateId,
      clickId,
      paymentRef: ref,
      amount: "9.00",
      grossAmount: "9.00",
      saleAmount: "30.00",
      currency: "usd",
      status: flagReason ? "FLAGGED" : "PENDING",
      flagReason,
      payableAt: new Date(Date.now() + 30 * DAY),
    },
  });
}

const emailKeys = async () => (await db.email.findMany({ orderBy: { dedupeKey: "asc" } })).map((e) => e.dedupeKey.split(":")[0]);

afterAll(async () => {
  await clearAll();
  await db.$disconnect();
});

describe("applications", () => {
  beforeEach(clearAll);

  it("tells the owner about an application and sends the affiliate nothing until it is answered", async () => {
    const { owner, merchant } = await productWithMail();
    const { program } = await seedReferral(merchant);
    const created = await createAffiliate(merchant.id, program.id, { name: "Alice", email: "alice@example.com", passwordHash: "x", status: "PENDING" });

    const emails = await db.email.findMany();
    expect(emails.map((e) => [e.dedupeKey.split(":")[0], e.to])).toEqual([["applied", owner.email]]);
    expect(emails[0].subject).toBe("Alice applied to your affiliate program");
    expect((await db.affiliate.findUniqueOrThrow({ where: { id: created.id } })).status).toBe("PENDING");
  });

  it("welcomes an approved affiliate once, and a declined one hears so", async () => {
    const { owner, merchant } = await productWithMail();
    const { program } = await seedReferral(merchant);
    const alice = await createAffiliate(merchant.id, program.id, { name: "Alice", email: "alice@example.com", passwordHash: "x", status: "PENDING" });
    const bob = await createAffiliate(merchant.id, program.id, { name: "Bob", email: "bob@example.com", passwordHash: "x", status: "PENDING" });

    expect(await decideAffiliate(owner.id, merchant.id, alice.id, "approve")).toBe(true);
    expect(await decideAffiliate(owner.id, merchant.id, alice.id, "approve")).toBe(false);
    expect(await decideAffiliate(owner.id, merchant.id, bob.id, "decline")).toBe(true);

    expect(await emailKeys()).toEqual(["applied", "applied", "declined", "welcome"]);
    const statuses = await db.affiliate.findMany({ where: { merchantId: merchant.id, email: { in: ["alice@example.com", "bob@example.com"] } }, select: { email: true, status: true }, orderBy: { email: "asc" } });
    expect(statuses).toEqual([
      { email: "alice@example.com", status: "ACTIVE" },
      { email: "bob@example.com", status: "DECLINED" },
    ]);
  });

  it("never declines an active affiliate, and lets the owner take a decline back", async () => {
    const owner = await seedOwner();
    const merchant = await seedMerchant(owner.id);
    const { program, affiliate } = await seedReferral(merchant);
    expect(await decideAffiliate(owner.id, merchant.id, affiliate.id, "decline")).toBe(false);

    const later = await createAffiliate(merchant.id, program.id, { name: "Cy", email: "cy@example.com", status: "PENDING" });
    await decideAffiliate(owner.id, merchant.id, later.id, "decline");
    expect(await decideAffiliate(owner.id, merchant.id, later.id, "approve")).toBe(true);
    expect((await db.affiliate.findUniqueOrThrow({ where: { id: later.id } })).status).toBe("ACTIVE");
  });

  it("refuses another owner's affiliate", async () => {
    const owner = await seedOwner();
    const merchant = await seedMerchant(owner.id);
    const { program } = await seedReferral(merchant);
    const pending = await createAffiliate(merchant.id, program.id, { name: "Dee", email: "dee@example.com", status: "PENDING" });
    const stranger = await seedOwner();
    const theirs = await seedMerchant(stranger.id);

    await expect(decideAffiliate(stranger.id, merchant.id, pending.id, "approve")).rejects.toThrow();
    expect(await decideAffiliate(stranger.id, theirs.id, pending.id, "approve")).toBe(false);
  });

  it("lists applications first, leaves declined ones out unless asked, and counts only active affiliates", async () => {
    const owner = await seedOwner();
    const merchant = await seedMerchant(owner.id);
    const { program, affiliate, click } = await seedReferral(merchant);
    await sale(merchant.id, affiliate.id, click.id, "in_active");
    const waiting = await createAffiliate(merchant.id, program.id, { name: "Wait", email: "wait@example.com", status: "PENDING" });
    const no = await createAffiliate(merchant.id, program.id, { name: "No", email: "no@example.com", status: "PENDING" });
    await decideAffiliate(owner.id, merchant.id, no.id, "decline");

    const page = { page: 1, pageSize: 25 };
    const listed = await listAffiliatesForMerchant(owner.id, merchant.id, { programId: null, query: null }, page);
    expect(listed.rows.map((r) => [r.id, r.status])).toEqual([
      [waiting.id, "PENDING"],
      [affiliate.id, "ACTIVE"],
    ]);
    const declined = await listAffiliatesForMerchant(owner.id, merchant.id, { programId: null, query: null, declined: true }, page);
    expect(declined.rows.map((r) => r.id)).toEqual([no.id]);

    expect(await getAffiliateSignals(owner.id, merchant.id)).toMatchObject({ total: 1, waiting: 1, declined: 1 });
    expect((await listProgramsForMerchant(owner.id, merchant.id))[0].affiliateCount).toBe(1);
  });

  it("writes no commission for an affiliate who is not active", async () => {
    const owner = await seedOwner();
    const merchant = await seedMerchant(owner.id);
    const { affiliate, click } = await seedReferral(merchant);
    await db.affiliate.update({ where: { id: affiliate.id }, data: { status: "PENDING" } });

    expect(await sale(merchant.id, affiliate.id, click.id, "in_pending")).toBe(false);
    expect(await db.commission.count()).toBe(0);
  });

  it("gives a waiting affiliate no promo code and no link discount", async () => {
    const owner = await seedOwner();
    const merchant = await seedMerchant(owner.id);
    const { program, affiliate } = await seedReferral(merchant);
    await db.program.update({ where: { id: program.id }, data: { discountRef: "coupon_20", discountLabel: "20% off", linkDiscount: true } });
    await db.affiliate.update({ where: { id: affiliate.id }, data: { status: "PENDING" } });

    expect(await claimPromoCode(affiliate.id, "ALICE20")).toMatchObject({ ok: false, error: "Approve this affiliate first" });
    expect(await linkDiscountNow(affiliate.id)).toBeNull();
  });
});

describe("held sales", () => {
  beforeEach(clearAll);

  it("holds a first sale bought with a throwaway email", async () => {
    const merchant = await seedMerchant((await seedOwner()).id);
    const { affiliate, click } = await seedReferral(merchant);
    expect(await heldSaleReason(merchant.id, affiliate, click.id, "Buyer@Mailinator.com")).toBe("disposable:buyer@mailinator.com");
    expect(await heldSaleReason(merchant.id, affiliate, click.id, "buyer@gmail.com")).toBeNull();
    expect(await heldSaleReason(merchant.id, affiliate, click.id, null)).toBeNull();
  });

  it("holds a first sale bought by another affiliate of the product", async () => {
    const merchant = await seedMerchant((await seedOwner()).id);
    const { affiliate, click } = await seedReferral(merchant);
    const other = await seedReferral(merchant, { affiliateEmail: "partner@example.com" });
    const elsewhere = await seedMerchant((await seedOwner()).id);
    await seedReferral(elsewhere, { affiliateEmail: "stranger@example.com" });

    expect(await heldSaleReason(merchant.id, affiliate, click.id, "Partner@example.com")).toBe("affiliate:partner@example.com");
    // Another product's affiliate is just a customer here.
    expect(await heldSaleReason(merchant.id, affiliate, click.id, "stranger@example.com")).toBeNull();
    // An affiliate's own email is the self referral check's job.
    expect(await heldSaleReason(merchant.id, other.affiliate, other.click.id, "partner@example.com")).toBeNull();
  });

  it("checks only a referral's first sale", async () => {
    const merchant = await seedMerchant((await seedOwner()).id);
    const { affiliate, click } = await seedReferral(merchant);
    await sale(merchant.id, affiliate.id, click.id, "in_first");
    expect(await heldSaleReason(merchant.id, affiliate, click.id, "buyer@yopmail.com")).toBeNull();
  });

  it("confirms a held sale as fraud, not as the affiliate's own purchase", async () => {
    const owner = await seedOwner();
    const merchant = await seedMerchant(owner.id);
    const { affiliate, click } = await seedReferral(merchant);
    await sale(merchant.id, affiliate.id, click.id, "in_held", "disposable:buyer@yopmail.com");
    const commission = await db.commission.findFirstOrThrow({ where: { paymentRef: "in_held" } });

    await confirmCommissionFraud(owner.id, merchant.id, commission.id);
    const after = await db.commission.findUniqueOrThrow({ where: { id: commission.id } });
    expect(after).toMatchObject({ status: "VOIDED", voidReason: "confirmed fraud" });
    expect(voidReasonText("confirmed fraud", "affiliate")).toBe("Removed by the program owner");
  });

  it("words each reason for the owner", () => {
    expect(flagReasonText("disposable:buyer@yopmail.com")).toEqual({
      title: "The buyer used a throwaway email address",
      evidence: ["Buyer buyer@yopmail.com"],
    });
    expect(flagReasonText("affiliate:partner@example.com")?.title).toBe("The buyer is another of your affiliates");
    expect(isSelfReferralFlag("card")).toBe(true);
    expect(isSelfReferralFlag("email:a@x.com a@x.com")).toBe(true);
    expect(isSelfReferralFlag("disposable:a@yopmail.com")).toBe(false);
    expect(isDisposableEmail("someone@sub.mailinator.com")).toBe(false);
    expect(isDisposableEmail("someone@guerrillamail.com")).toBe(true);
  });
});
