// Every MCP tool, through the real endpoint and the official client: what it
// answers, what it refuses, and that one Owner's key never reaches another
// Owner's data. Destructive on the scratch DATABASE_URL.
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { db } from "@/lib/db";
import { encrypt } from "@/lib/crypto";
import { createApiKey } from "@/lib/apiKey";
import { resetMcpLimits } from "@/lib/mcp/endpoint";
import { resetWriteLimit } from "@/lib/mcp/context";
import { clearAll, seedOwner, seedCommission, connect, call } from "./helpers";

type Seed = Awaited<ReturnType<typeof seedOwner>>;

async function clientFor(ownerId: string, canWrite = true): Promise<Client> {
  const made = await createApiKey(ownerId, { name: "test", canWrite });
  if ("error" in made) throw new Error(made.error);
  return connect(made.key);
}

describe("MCP tools", () => {
  let a: Seed;
  let b: Seed;
  let mcp: Client;
  let other: Client;

  beforeEach(async () => {
    await clearAll();
    resetMcpLimits();
    resetWriteLimit();
    a = await seedOwner("a");
    b = await seedOwner("b");
    mcp = await clientFor(a.ownerId);
    other = await clientFor(b.ownerId);
  });
  afterAll(async () => {
    await clearAll();
    await db.$disconnect();
  });

  describe("reading", () => {
    it("list_products answers only the key's own products", async () => {
      const { data } = await call(mcp, "list_products");
      expect(data.map((p: { slug: string }) => p.slug)).toEqual(["a-shop"]);
    });

    it("get_report sums a window, with attributed revenue and what is owed", async () => {
      await seedCommission(a.merchant.id, a.affiliate.id, a.standard.id, "PENDING");
      const { data } = await call(mcp, "get_report", { product: "a-shop", range: "30d" });
      expect(data.sales).toBe(1);
      expect(data.attributedRevenueLiveMode).toEqual([{ currency: "usd", amount: "50.00" }]);
      expect(data.owedToAffiliates).toEqual([{ currency: "usd", total: "10.00" }]);
      expect(data.topAffiliates[0].email).toBe(a.affiliate.email);
      // By id as well as by slug.
      expect((await call(mcp, "get_report", { product: a.merchant.id })).data.product.slug).toBe("a-shop");
    });

    it("list_programs answers terms and signup links", async () => {
      const { data } = await call(mcp, "list_programs", { product: "a-shop" });
      expect(data.map((p: { name: string }) => p.name)).toEqual(["Standard", "VIP"]);
      expect(data[0].signupLink).toBe(`https://${a.merchant.domain}/affiliates/signup/standard`);
      expect(data[1].signupOpen).toBe(false);
    });

    it("list_affiliates filters by program and search", async () => {
      expect((await call(mcp, "list_affiliates", { product: "a-shop" })).data.affiliates).toHaveLength(1);
      expect((await call(mcp, "list_affiliates", { product: "a-shop", program: "vip" })).data.affiliates).toHaveLength(0);
      const found = await call(mcp, "list_affiliates", { product: "a-shop", search: "alice" });
      expect(found.data.affiliates[0].referralLink).toMatch(/^https:\/\/a\.example\.com\?via=alice-a-/);
    });

    it("get_affiliate answers links, promo codes, owed and recent commissions", async () => {
      await seedCommission(a.merchant.id, a.affiliate.id, a.standard.id, "PENDING");
      const { data } = await call(mcp, "get_affiliate", { product: "a-shop", affiliate: a.affiliate.id });
      expect(data.email).toBe(a.affiliate.email);
      expect(data.links).toHaveLength(1);
      expect(data.owed.total).toEqual([{ currency: "usd", total: "10.00" }]);
      expect(data.recentCommissions).toHaveLength(1);
      expect(data.commissionRatePercent).toBe("20");
    });

    it("top_affiliates and quiet_affiliates", async () => {
      await seedCommission(a.merchant.id, a.affiliate.id, a.standard.id, "PENDING");
      expect((await call(mcp, "top_affiliates", { product: "a-shop" })).data.affiliates).toHaveLength(1);

      const quiet = await db.affiliate.create({
        data: { merchantId: a.merchant.id, programId: a.standard.id, email: "quiet@example.com", createdAt: new Date(Date.now() - 90 * 86_400_000) },
      });
      const { data } = await call(mcp, "quiet_affiliates", { product: "a-shop", days: 30 });
      expect(data.affiliates.map((x: { id: string }) => x.id)).toEqual([quiet.id]);
    });

    it("list_commissions says why an unpaid one is held", async () => {
      await seedCommission(a.merchant.id, a.affiliate.id, a.standard.id, "FLAGGED");
      const { data } = await call(mcp, "list_commissions", { product: "a-shop", status: "FLAGGED" });
      expect(data.commissions).toHaveLength(1);
      expect(data.commissions[0].heldBecause).toMatch(/^Flagged for review/);
      expect(data.totalsByStatus.find((t: { status: string }) => t.status === "FLAGGED").count).toBe(1);
    });

    it("list_payouts_due and list_payouts", async () => {
      const c = await seedCommission(a.merchant.id, a.affiliate.id, a.standard.id, "PENDING");
      await db.commission.update({ where: { id: c.id }, data: { status: "PAYABLE" } });
      const due = await call(mcp, "list_payouts_due", { product: "a-shop" });
      expect(due.data.readyToPay).toHaveLength(1);
      expect(due.data.readyToPay[0]).toMatchObject({ affiliateId: a.affiliate.id, total: "10.00", commissions: 1 });
      expect((await call(mcp, "list_payouts", { product: "a-shop" })).data.payouts).toEqual([]);
    });

    it("list_discounts says when no payment provider is connected", async () => {
      expect((await call(mcp, "list_discounts", { product: "a-shop" })).data.discounts).toEqual([]);
    });
  });

  describe("another Owner's data", () => {
    it("is not found by product, by slug or by id", async () => {
      for (const product of ["a-shop", a.merchant.id]) {
        for (const tool of ["get_report", "list_programs", "list_affiliates", "list_commissions", "list_payouts_due", "list_payouts", "quiet_affiliates", "top_affiliates"]) {
          expect((await call(other, tool, { product })).error, `${tool} ${product}`).toMatch(/^Product not found/);
        }
      }
    });

    it("is not reached through nested ids on the caller's own product", async () => {
      const flagged = await seedCommission(a.merchant.id, a.affiliate.id, a.standard.id, "FLAGGED");
      expect((await call(other, "get_affiliate", { product: "b-shop", affiliate: a.affiliate.id })).error).toMatch(/Affiliate not found/);
      expect((await call(other, "list_affiliates", { product: "b-shop", program: a.standard.id })).error).toMatch(/Program not found/);
      expect((await call(other, "list_commissions", { product: "b-shop", affiliate: a.affiliate.id })).data.commissions).toEqual([]);

      const moved = await call(other, "move_affiliates", { product: "b-shop", affiliates: [a.affiliate.id], program: "vip" });
      expect(moved.data.results).toEqual([{ affiliate: a.affiliate.id, moved: false, error: "Affiliate not found" }]);
      expect((await call(other, "set_affiliate_rate", { product: "b-shop", affiliate: a.affiliate.id, commissionRatePercent: 50 })).error).toBe("Affiliate not found");
      expect((await call(other, "create_affiliate_link", { product: "b-shop", affiliate: a.affiliate.id, code: "stolen" })).error).toMatch(/Affiliate not found/);
      expect((await call(other, "invite_affiliate", { product: "b-shop", program: a.standard.id, email: "x@example.com" })).error).toMatch(/Program not found/);
      expect((await call(other, "update_program", { product: "b-shop", program: a.standard.id, name: "Hijack" })).error).toMatch(/Program not found/);
      expect((await call(other, "approve_flagged_commission", { product: "b-shop", commission: flagged.id })).error).toBe("Flagged commission not found");
      expect((await call(other, "confirm_self_referral", { product: "b-shop", commission: flagged.id })).error).toMatch(/Commission not found/);
      expect((await call(other, "void_commission", { product: "b-shop", commission: flagged.id, reason: "x" })).error).toMatch(/Commission not found/);
      expect((await call(other, "turn_off_promo_code", { product: "b-shop", affiliate: a.affiliate.id, promoCode: "x" })).error).toBeTruthy();

      const affiliate = await db.affiliate.findUnique({ where: { id: a.affiliate.id } });
      expect(affiliate).toMatchObject({ programId: a.standard.id, customCommissionRate: null });
      expect((await db.commission.findUnique({ where: { id: flagged.id } }))?.status).toBe("FLAGGED");
      expect(await db.affiliateLink.count({ where: { code: "stolen" } })).toBe(0);
      expect((await db.program.findUnique({ where: { id: a.standard.id } }))?.name).toBe("Standard");
    });
  });

  describe("changing", () => {
    it("create_program validates like the dashboard form", async () => {
      const base = { product: "a-shop", name: "Partners", commissionRatePercent: 30, duration: "FIXED_MONTHS", attributionWindowDays: 30, holdingPeriodDays: 14, signupOpen: true };
      expect((await call(mcp, "create_program", { ...base })).error).toBe("Enter how many months the commission is paid for");
      const { data } = await call(mcp, "create_program", { ...base, durationMonths: 12, minimumPayout: 50 });
      expect(data.created.slug).toBe("partners");
      const program = await db.program.findFirst({ where: { merchantId: a.merchant.id, slug: "partners" } });
      expect(program).toMatchObject({ commissionDurationMonths: 12, holdingPeriodDays: 14 });
      expect(program?.minimumPayout?.toFixed(2)).toBe("50.00");
    });

    it("update_program changes only the fields given", async () => {
      const { data } = await call(mcp, "update_program", { product: "a-shop", program: "standard", commissionRatePercent: 25, signupOpen: false });
      expect(data).toMatchObject({ name: "Standard", signupOpen: false, holdingPeriodDays: 30 });
      expect(String(data.defaultCommissionRate)).toBe("25");
      expect((await call(mcp, "update_program", { product: "a-shop", program: "standard", name: "  " })).error).toBe("Name is required");
    });

    it("create_program and update_program take a fixed amount and tiers, validated like the form", async () => {
      const base = { product: "a-shop", name: "Flat", duration: "ONE_TIME", attributionWindowDays: 30, holdingPeriodDays: 14, signupOpen: true };
      expect((await call(mcp, "create_program", { ...base, commissionType: "FIXED", fixedAmount: 10 })).error).toBe(
        "Currency must be a three letter code like USD"
      );
      expect(
        (await call(mcp, "create_program", { ...base, commissionType: "FIXED", fixedAmount: 10, fixedCurrency: "usd", tiers: [{ minCustomers: 5, value: 8 }] })).error
      ).toBe("Each tier must pay more than the one before it");
      await call(mcp, "create_program", {
        ...base,
        commissionType: "FIXED",
        fixedAmount: 10,
        fixedCurrency: "USD",
        tiers: [{ minCustomers: 5, value: 15 }],
      });
      const { data: programs } = await call(mcp, "list_programs", { product: "a-shop" });
      const flat = programs.find((p: { slug: string }) => p.slug === "flat");
      expect(flat).toMatchObject({
        commissionType: "FIXED",
        fixedCommissionAmount: "10.00",
        fixedCommissionCurrency: "usd",
        rewardTiers: [{ minCustomers: 5, value: "15.00" }],
      });

      const { data } = await call(mcp, "update_program", { product: "a-shop", program: "flat", fixedAmount: 12 });
      expect(data).toMatchObject({ fixedCommissionAmount: "12.00", rewardTiers: [{ minCustomers: 5, value: "15.00" }] });
      const { data: cleared } = await call(mcp, "update_program", { product: "a-shop", program: "flat", tiers: [] });
      expect(cleared.rewardTiers).toEqual([]);
    });

    it("invite_affiliate invites by email, and hands back the link to share while email is off", async () => {
      const { data } = await call(mcp, "invite_affiliate", { product: "a-shop", program: "vip", email: "Bob@Example.com" });
      expect(data).toMatchObject({ invited: "bob@example.com", program: "VIP", emailed: false });
      expect(data.inviteLink).toMatch(new RegExp(`^https://${a.merchant.domain!.replaceAll(".", "\\.")}/affiliates/signup/vip\\?invite=`));
      expect(data.note).toMatch(/^Email is off/);
      // Nothing is created until they sign up.
      expect(await db.affiliate.count({ where: { email: "bob@example.com" } })).toBe(0);

      await db.merchant.update({
        where: { id: a.merchant.id },
        data: { smtpHost: "smtp.example.com", smtpPort: 587, smtpUser: "u", smtpPasswordEnc: encrypt("p"), mailFrom: "hi@example.com" },
      });
      expect((await call(mcp, "invite_affiliate", { product: "a-shop", program: "vip", email: "cleo@example.com" })).data).toMatchObject({ emailed: true });
      expect(await db.email.count({ where: { to: "cleo@example.com" } })).toBe(1);

      expect((await call(mcp, "invite_affiliate", { product: "a-shop", program: "vip", email: a.affiliate.email })).error).toMatch(/already an affiliate/);
      expect((await call(mcp, "invite_affiliate", { product: "a-shop", program: "vip", email: "nope" })).error).toBe("Enter a valid email address");
    });

    it("never hands an affiliate's payout account to the assistant, only the method", async () => {
      await db.affiliate.update({ where: { id: a.affiliate.id }, data: { payoutDetails: "PayPal: alice-pays@example.com" } });
      const c = await seedCommission(a.merchant.id, a.affiliate.id, a.standard.id, "PENDING");
      await db.commission.update({ where: { id: c.id }, data: { status: "PAYABLE" } });
      const detail = await call(mcp, "get_affiliate", { product: "a-shop", affiliate: a.affiliate.id });
      expect(detail.data.payout).toEqual({ method: "PayPal", detailsGiven: true });
      const due = await call(mcp, "list_payouts_due", { product: "a-shop" });
      expect(due.data.readyToPay[0].payout).toEqual({ method: "PayPal", detailsGiven: true });
      expect(JSON.stringify([detail, due])).not.toContain("alice-pays@example.com");
    });

    it("move_affiliates moves several at once", async () => {
      const second = await db.affiliate.create({ data: { merchantId: a.merchant.id, programId: a.standard.id, email: "z@example.com" } });
      const { data } = await call(mcp, "move_affiliates", { product: "a-shop", affiliates: [a.affiliate.id, second.id], program: "vip" });
      expect(data.results.every((r: { moved: boolean }) => r.moved)).toBe(true);
      expect(await db.affiliate.count({ where: { programId: a.vip.id } })).toBe(2);
    });

    it("set_affiliate_rate sets and clears a custom rate", async () => {
      await call(mcp, "set_affiliate_rate", { product: "a-shop", affiliate: a.affiliate.id, commissionRatePercent: 35 });
      expect((await db.affiliate.findUnique({ where: { id: a.affiliate.id } }))?.customCommissionRate?.toString()).toBe("35");
      await call(mcp, "set_affiliate_rate", { product: "a-shop", affiliate: a.affiliate.id, commissionRatePercent: null });
      expect((await db.affiliate.findUnique({ where: { id: a.affiliate.id } }))?.customCommissionRate).toBeNull();
      expect((await call(mcp, "set_affiliate_rate", { product: "a-shop", affiliate: a.affiliate.id, commissionRatePercent: 0 })).error).toMatch(/greater than 0/);
    });

    it("create_affiliate_link validates the code and path", async () => {
      const { data } = await call(mcp, "create_affiliate_link", { product: "a-shop", affiliate: a.affiliate.id, code: "alice-pricing", destinationPath: "/pricing" });
      expect(data.url).toBe("https://a.example.com/pricing?via=alice-pricing");
      expect((await call(mcp, "create_affiliate_link", { product: "a-shop", affiliate: a.affiliate.id, code: "alice-pricing" })).error).toMatch(/already taken/);
      expect((await call(mcp, "create_affiliate_link", { product: "a-shop", affiliate: a.affiliate.id, code: "NOT OK" })).error).toBeTruthy();
    });

    it("promo code tools answer the provider's refusal", async () => {
      expect((await call(mcp, "issue_promo_code", { product: "a-shop", affiliate: a.affiliate.id, code: "ALICE20" })).error).toBeTruthy();
      expect((await call(mcp, "add_promo_code", { product: "a-shop", affiliate: a.affiliate.id, code: "ALICE20" })).error).toBeTruthy();
      expect((await call(mcp, "turn_off_promo_code", { product: "a-shop", affiliate: a.affiliate.id, promoCode: "nope" })).error).toMatch(/Promo code not found/);
      expect(await db.affiliatePromoCode.count()).toBe(0);
    });

    it("approve_flagged_commission clears the flag", async () => {
      const c = await seedCommission(a.merchant.id, a.affiliate.id, a.standard.id, "FLAGGED");
      const { data } = await call(mcp, "approve_flagged_commission", { product: "a-shop", commission: c.id });
      expect(data.status).toBe("PAYABLE");
      expect((await call(mcp, "approve_flagged_commission", { product: "a-shop", commission: c.id })).error).toBe("Flagged commission not found");
    });

    it("confirm_self_referral voids the referral and stops it earning", async () => {
      const c = await seedCommission(a.merchant.id, a.affiliate.id, a.standard.id, "FLAGGED");
      const { data } = await call(mcp, "confirm_self_referral", { product: "a-shop", commission: c.id });
      expect(data).toMatchObject({ status: "VOIDED", voidReason: "confirmed self-referral" });
      expect((await db.click.findUnique({ where: { id: c.clickId } }))?.fraudConfirmedAt).toBeInstanceOf(Date);
    });

    it("void_commission records the reason, and refuses a paid one", async () => {
      const c = await seedCommission(a.merchant.id, a.affiliate.id, a.standard.id, "PENDING");
      expect((await call(mcp, "void_commission", { product: "a-shop", commission: c.id, reason: "refund" })).data).toMatchObject({ status: "VOIDED", voidReason: "refund (by owner)" });
      const paid = await seedCommission(a.merchant.id, a.affiliate.id, a.standard.id, "PENDING");
      await db.commission.update({ where: { id: paid.id }, data: { status: "PAID", paidAt: new Date() } });
      expect((await call(mcp, "void_commission", { product: "a-shop", commission: paid.id, reason: "x" })).error).toMatch(/already paid/);
    });

    it("caps invites through assistants per Owner per day", async () => {
      // Two keys, so the per-key write budget is not what stops it.
      for (let i = 0; i < 25; i++) expect((await call(mcp, "invite_affiliate", { product: "a-shop", program: "vip", email: `p${i}@example.com` })).error).toBeUndefined();
      const second = await clientFor(a.ownerId);
      for (let i = 25; i < 50; i++) expect((await call(second, "invite_affiliate", { product: "a-shop", program: "vip", email: `p${i}@example.com` })).error).toBeUndefined();
      expect((await call(second, "invite_affiliate", { product: "a-shop", program: "vip", email: "more@example.com" })).error).toMatch(/50 invites/);
    });

    it("limits writes per key", async () => {
      for (let i = 0; i < 30; i++) {
        expect((await call(mcp, "set_affiliate_rate", { product: "a-shop", affiliate: a.affiliate.id, commissionRatePercent: 10 + i })).error).toBeUndefined();
      }
      expect((await call(mcp, "set_affiliate_rate", { product: "a-shop", affiliate: a.affiliate.id, commissionRatePercent: 50 })).error).toMatch(/Too many changes/);
      // Reading is not held back by it.
      expect((await call(mcp, "list_products")).data).toHaveLength(1);
    });
  });
});
