// Destructive: runs db.click.deleteMany() / db.affiliateLink.deleteMany() /
// db.affiliate.deleteMany() / db.program.deleteMany() / db.merchant.deleteMany() /
// db.owner.deleteMany() before every test. Point DATABASE_URL at a disposable
// database, never a real deployment's data.
//
// AffiliateLink.code is globally unique across the instance, not scoped to a
// Merchant, so a code belonging to one Merchant resolves for any Host. The
// route used to enforce non-attribution across Merchants as part of the SQL
// row lookup; this branch moved it into an application-level comparison of
// the link's Affiliate.merchantId against the Host's resolved Merchant.id
// (src/app/api/track/route.ts). A regression there would silently attribute
// one Merchant's clicks to another and clicks become commissions, so this is
// the one guard on this endpoint that must not merge untested.
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

// Work the route leaves for after its answer, kept here rather than run: a
// test has no request scope for Next to run it in.
const later = vi.hoisted(() => [] as (() => unknown)[]);
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (fn: () => unknown) => later.push(fn),
}));

import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { GET } from "@/app/api/track/route";
import { REFERRAL_QUERY_PARAM } from "@/lib/referral";
import { resetTrackThrottle } from "@/lib/trackThrottle";
import { resetLinkCodeFailures } from "@/lib/promoCode";

let hasDatabase = false;
if (process.env.DATABASE_URL) {
  try {
    await db.$connect();
    hasDatabase = true;
  } catch {
    hasDatabase = false;
  }
}

if (!hasDatabase) {
  // eslint-disable-next-line no-console
  console.warn(
    "Skipping test/app/api/track/route.test.ts: no reachable DATABASE_URL. Set DATABASE_URL to a disposable database to run these tests."
  );
}

async function seedMerchantWithAffiliate(tag: string) {
  const owner = await db.owner.create({
    data: { email: `track-route-${tag}-owner@example.com`, passwordHash: "x" },
  });
  const merchant = await db.merchant.create({
    data: {
      slug: crypto.randomUUID(),
      ownerId: owner.id,
      name: `Track Route ${tag}`,
      domain: `track-route-${tag}.example.com`,
      websiteUrl: `https://track-route-${tag}.example.com`,
    },
  });
  const program = await db.program.create({
    data: {
      slug: crypto.randomUUID(),
      merchantId: merchant.id,
      name: "Standard",
      defaultCommissionRate: "20.00",
      commissionDurationType: "FOREVER",
      attributionWindowDays: 60,
      holdingPeriodDays: 30,
    },
  });
  const affiliate = await db.affiliate.create({
    data: {
      merchantId: merchant.id,
      programId: program.id,
      email: `track-route-${tag}@example.com`,
      links: { create: { code: `track-route-${tag}-code`, isPrimary: true } },
    },
  });
  const link = await db.affiliateLink.findFirstOrThrow({ where: { affiliateId: affiliate.id } });
  return { merchant: { ...merchant, domain: merchant.domain! }, affiliate, link };
}

function requestFor(host: string, code: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://${host}/api/track?${REFERRAL_QUERY_PARAM}=${code}`, {
    headers: { host, ...headers },
  });
}

describe.skipIf(!hasDatabase)("GET /api/track", () => {
  beforeEach(async () => {
    resetTrackThrottle();
    resetLinkCodeFailures();
    await db.referredSubscription.deleteMany();
    await db.click.deleteMany();
    await db.affiliatePromoCode.deleteMany();
    await db.retiredLinkCode.deleteMany();
    await db.affiliateLink.deleteMany();
    await db.affiliate.deleteMany();
    await db.program.deleteMany();
    await db.merchant.deleteMany();
    await db.owner.deleteMany();
  });

  afterAll(async () => {
    await db.referredSubscription.deleteMany();
    await db.click.deleteMany();
    await db.affiliatePromoCode.deleteMany();
    await db.retiredLinkCode.deleteMany();
    await db.affiliateLink.deleteMany();
    await db.affiliate.deleteMany();
    await db.program.deleteMany();
    await db.merchant.deleteMany();
    await db.owner.deleteMany();
    await db.$disconnect();
  });

  it("404s and records no Click when the code's Merchant does not match the requesting Host's Merchant", async () => {
    const a = await seedMerchantWithAffiliate("a");
    const b = await seedMerchantWithAffiliate("b");

    // Merchant A's own code, requested on Merchant B's Host.
    const res = await GET(requestFor(b.merchant.domain, a.link.code));

    expect(res.status).toBe(404);
    expect(await db.click.count()).toBe(0);
  });

  it.each(["PENDING", "DECLINED"] as const)("404s and records no Click for an affiliate who is %s", async (status) => {
    const a = await seedMerchantWithAffiliate("a");
    await db.affiliate.update({ where: { id: a.affiliate.id }, data: { status } });

    const res = await GET(requestFor(a.merchant.domain, a.link.code));

    expect(res.status).toBe(404);
    expect(await db.click.count()).toBe(0);
  });

  it("attributes a click when the code and the Host belong to the same Merchant", async () => {
    const a = await seedMerchantWithAffiliate("a");
    await seedMerchantWithAffiliate("b"); // present to prove the match isn't accidental

    const res = await GET(requestFor(a.merchant.domain, a.link.code));

    expect(res.status).toBe(200);
    const clicks = await db.click.findMany();
    expect(clicks).toHaveLength(1);
    expect(clicks[0].affiliateId).toBe(a.affiliate.id);
    expect(clicks[0].programId).toBe(a.affiliate.programId);
    expect(clicks[0].linkId).toBe(a.link.id);
  });

  it("matches a code in whatever case an old link carries it", async () => {
    const a = await seedMerchantWithAffiliate("a");
    const res = await GET(requestFor(a.merchant.domain, a.link.code.toUpperCase()));
    expect(res.status).toBe(200);
    expect(await db.click.count()).toBe(1);
  });

  it("gives two visitors behind one address their own clicks", async () => {
    const a = await seedMerchantWithAffiliate("a");
    const office = { "x-forwarded-for": "198.51.100.1, 203.0.113.7" };

    const first = await (await GET(requestFor(a.merchant.domain, a.link.code, office))).json();
    const second = await (await GET(requestFor(a.merchant.domain, a.link.code, office))).json();

    expect(second.referralToken).not.toBe(first.referralToken);
    expect(await db.click.count()).toBe(2);
  });

  it("hands a browser that sends back its live token that same token instead of a second click", async () => {
    const a = await seedMerchantWithAffiliate("a");

    const first = await (await GET(requestFor(a.merchant.domain, a.link.code))).json();
    const again = await (
      await GET(requestFor(a.merchant.domain, `${a.link.code}&token=${first.referralToken}`))
    ).json();

    expect(again.referralToken).toBe(first.referralToken);
    expect(await db.click.count()).toBe(1);
  });

  it("starts a new click when the token sent back is from an earlier visit, not a reload", async () => {
    const a = await seedMerchantWithAffiliate("a");

    const first = await (await GET(requestFor(a.merchant.domain, a.link.code))).json();
    await db.click.update({
      where: { referralToken: first.referralToken },
      data: { createdAt: new Date(Date.now() - 11 * 60 * 1000) },
    });
    const later = await (
      await GET(requestFor(a.merchant.domain, `${a.link.code}&token=${first.referralToken}`))
    ).json();

    expect(later.referralToken).not.toBe(first.referralToken);
    expect(await db.click.count()).toBe(2);
  });

  it("never hands back a click confirmed as a self referral", async () => {
    const a = await seedMerchantWithAffiliate("a");

    const first = await (await GET(requestFor(a.merchant.domain, a.link.code))).json();
    await db.click.update({ where: { referralToken: first.referralToken }, data: { fraudConfirmedAt: new Date() } });
    const again = await (
      await GET(requestFor(a.merchant.domain, `${a.link.code}&token=${first.referralToken}`))
    ).json();

    expect(again.referralToken).not.toBe(first.referralToken);
  });

  it("starts a new click when the token sent back belongs to another link", async () => {
    const a = await seedMerchantWithAffiliate("a");
    const other = await db.affiliateLink.create({
      data: { code: "track-route-a-second", affiliateId: a.affiliate.id },
    });

    const first = await (await GET(requestFor(a.merchant.domain, a.link.code))).json();
    const next = await (
      await GET(requestFor(a.merchant.domain, `${other.code}&token=${first.referralToken}`))
    ).json();

    expect(next.referralToken).not.toBe(first.referralToken);
    expect(await db.click.count()).toBe(2);
  });

  it("does not attribute a code its affiliate retired", async () => {
    const a = await seedMerchantWithAffiliate("a");
    await db.retiredLinkCode.create({
      data: { code: "track-route-a-old", affiliateId: a.affiliate.id, merchantId: a.merchant.id },
    });

    const res = await GET(requestFor(a.merchant.domain, "track-route-a-old"));

    expect(res.status).toBe(404);
    expect(await db.click.count()).toBe(0);
  });

  describe("a program that applies its discount through links", () => {
    async function withDiscount(tag: string, program: { linkDiscount?: boolean } = {}) {
      const seeded = await seedMerchantWithAffiliate(tag);
      await db.program.update({
        where: { id: seeded.affiliate.programId },
        data: { discountRef: "coupon_20", discountLabel: "20% off for 3 months", linkDiscount: true, ...program },
      });
      return seeded;
    }
    const giveCode = (merchantId: string, affiliateId: string) =>
      db.affiliatePromoCode.create({
        data: { merchantId, affiliateId, promoCodeRef: "promo_123", code: "SARAH20", issued: true, discountLabel: "20% off for 3 months" },
      });

    it("hands back the affiliate's code with the token", async () => {
      const a = await withDiscount("a");
      await giveCode(a.merchant.id, a.affiliate.id);

      const body = await (await GET(requestFor(a.merchant.domain, a.link.code))).json();

      expect(body).toEqual({
        referralToken: expect.any(String),
        discount: { code: "SARAH20", ref: "promo_123" },
      });
      expect(later).toHaveLength(0);
    });

    it("answers at once while the affiliate's first code is made after the answer", async () => {
      const a = await withDiscount("a");
      await db.merchant.update({ where: { id: a.merchant.id }, data: { paymentKeyEnc: "x" } });
      later.length = 0;

      const body = await (await GET(requestFor(a.merchant.domain, a.link.code))).json();

      expect(body).toEqual({ referralToken: expect.any(String), discountPending: true });
      expect(later).toHaveLength(1);
      expect(await db.click.count()).toBe(1);
    });

    it("hands it back on a reload too", async () => {
      const a = await withDiscount("a");
      await giveCode(a.merchant.id, a.affiliate.id);
      const first = await (await GET(requestFor(a.merchant.domain, a.link.code))).json();

      const reload = await (
        await GET(new NextRequest(`http://${a.merchant.domain}/api/track?${REFERRAL_QUERY_PARAM}=${a.link.code}&token=${first.referralToken}`, { headers: { host: a.merchant.domain } }))
      ).json();

      expect(reload).toEqual({ referralToken: first.referralToken, discount: expect.objectContaining({ code: "SARAH20" }) });
      expect(await db.click.count()).toBe(1);
    });

    it("hands back only the token when the program does not apply it through links", async () => {
      const a = await withDiscount("a", { linkDiscount: false });
      await giveCode(a.merchant.id, a.affiliate.id);

      const body = await (await GET(requestFor(a.merchant.domain, a.link.code))).json();

      expect(Object.keys(body)).toEqual(["referralToken"]);
    });

    it("still tracks the click when the code cannot be made", async () => {
      // No payment key to make the code with.
      const a = await withDiscount("a");

      const res = await GET(requestFor(a.merchant.domain, a.link.code));

      expect(res.status).toBe(200);
      expect(Object.keys(await res.json())).toEqual(["referralToken"]);
      expect(await db.click.count()).toBe(1);
    });
  });
});
