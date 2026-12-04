// The discount a held referral still carries, asked on a later page. Only the
// visitor's own live click on this Merchant answers with one.
//
// Destructive: clears Click / AffiliatePromoCode / AffiliateLink / Affiliate /
// Program / Merchant / Owner. Runs against the scratch DATABASE_URL.
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { GET } from "@/app/api/track/discount/route";
import { resetLinkCodeFailures } from "@/lib/promoCode";
import { resetTrackThrottle } from "@/lib/trackThrottle";

async function clear() {
  await db.click.deleteMany();
  await db.affiliatePromoCode.deleteMany();
  await db.affiliateLink.deleteMany();
  await db.affiliate.deleteMany();
  await db.program.deleteMany();
  await db.merchant.deleteMany();
  await db.owner.deleteMany();
}

async function seed(tag: string) {
  const owner = await db.owner.create({ data: { email: `discount-${tag}-${crypto.randomUUID()}@example.com`, passwordHash: "x" } });
  const merchant = await db.merchant.create({
    data: { slug: crypto.randomUUID(), ownerId: owner.id, name: tag, domain: `discount-${tag}.example.com`, websiteUrl: `https://${tag}.example.com` },
  });
  const program = await db.program.create({
    data: {
      slug: crypto.randomUUID(),
      merchantId: merchant.id,
      name: "Partners",
      defaultCommissionRate: 20,
      commissionDurationType: "FOREVER",
      attributionWindowDays: 60,
      holdingPeriodDays: 30,
      discountRef: "coupon_20",
      discountLabel: "20% off for 3 months",
      linkDiscount: true,
    },
  });
  const affiliate = await db.affiliate.create({
    data: { merchantId: merchant.id, programId: program.id, email: `sarah-${tag}@example.com`, name: "Sarah" },
  });
  const link = await db.affiliateLink.create({ data: { affiliateId: affiliate.id, code: `sarah-${tag}`, isPrimary: true } });
  await db.affiliatePromoCode.create({
    data: { merchantId: merchant.id, affiliateId: affiliate.id, promoCodeRef: `promo_${tag}`, code: "SARAH20", issued: true, discountLabel: "20% off for 3 months" },
  });
  const click = (data: { expiresAt?: Date; fraudConfirmedAt?: Date; promoCheckoutRef?: string } = {}) =>
    db.click.create({
      data: {
        affiliateId: affiliate.id,
        programId: program.id,
        linkId: link.id,
        referralToken: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 86_400_000),
        ...data,
      },
    });
  return { merchant, program, affiliate, click };
}

const ask = (host: string, token: string, from?: string) =>
  GET(new NextRequest(`http://${host}/api/track/discount?token=${token}`, { headers: { host, ...(from ? { "x-forwarded-for": from } : {}) } }));

describe("GET /api/track/discount", () => {
  beforeEach(async () => {
    resetLinkCodeFailures();
    resetTrackThrottle();
    await clear();
  });
  afterAll(async () => {
    await clear();
    await db.$disconnect();
  });

  it("answers with the discount the visitor's click still carries", async () => {
    const a = await seed("a");
    const { referralToken } = await a.click();

    const res = await ask(a.merchant.domain!, referralToken);

    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({
      // No banner on this program, so no name either.
      discount: { code: "SARAH20", ref: "promo_a", label: "20% off for 3 months", name: null, banner: false, newCustomersOnly: true },
    });
  });

  it("answers 503 when it cannot tell, so the script keeps what it held", async () => {
    const a = await seed("a");
    const { referralToken } = await a.click();
    const spy = vi.spyOn(db.affiliate, "findUnique").mockRejectedValueOnce(new Error("database gone"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await ask(a.merchant.domain!, referralToken);

    expect(res.status).toBe(503);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    spy.mockRestore();
    log.mockRestore();
  });

  it("limits how often one visitor asks", async () => {
    const a = await seed("a");
    const { referralToken } = await a.click();
    for (let i = 0; i < 120; i++) expect((await ask(a.merchant.domain!, referralToken, "203.0.113.7")).status).toBe(200);
    expect((await ask(a.merchant.domain!, referralToken, "203.0.113.7")).status).toBe(429);
    expect((await ask(a.merchant.domain!, referralToken, "203.0.113.8")).status).toBe(200);
  });

  it("answers nothing once the program stops applying it, or the code is turned off", async () => {
    const a = await seed("a");
    const { referralToken } = await a.click();

    await db.affiliatePromoCode.updateMany({ data: { disabledAt: new Date() } });
    // A code the owner turned off is not replaced.
    expect(await (await ask(a.merchant.domain!, referralToken)).json()).toEqual({});

    await db.affiliatePromoCode.updateMany({ data: { disabledAt: null } });
    await db.program.update({ where: { id: a.program.id }, data: { linkDiscount: false } });
    expect(await (await ask(a.merchant.domain!, referralToken)).json()).toEqual({});
  });

  it("answers nothing for a click out of its window, confirmed as fraud, or standing in for a code sale", async () => {
    const a = await seed("a");
    for (const click of [
      await a.click({ expiresAt: new Date(Date.now() - 1000) }),
      await a.click({ fraudConfirmedAt: new Date() }),
      await a.click({ promoCheckoutRef: "cs_123" }),
    ]) {
      expect(await (await ask(a.merchant.domain!, click.referralToken)).json()).toEqual({});
    }
  });

  it("answers nothing for an unknown token, or one from another Merchant", async () => {
    const a = await seed("a");
    const b = await seed("b");
    const { referralToken } = await a.click();

    expect(await (await ask(a.merchant.domain!, crypto.randomUUID())).json()).toEqual({});
    expect(await (await ask(b.merchant.domain!, referralToken)).json()).toEqual({});
  });

  it("refuses a request with no token, and a host that is no Merchant", async () => {
    const a = await seed("a");
    const { referralToken } = await a.click();

    expect((await GET(new NextRequest(`http://${a.merchant.domain}/api/track/discount`, { headers: { host: a.merchant.domain! } }))).status).toBe(400);
    expect((await ask("nobody.example.com", referralToken)).status).toBe(404);
  });
});
