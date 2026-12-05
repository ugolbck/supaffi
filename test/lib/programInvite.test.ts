// Inviting someone to a program: the sealed link, and the email when the
// product has one. Destructive on the scratch DATABASE_URL.
import { describe, it, expect, beforeEach, afterAll } from "vitest";

process.env.MASTER_ENCRYPTION_KEY ??= "0".repeat(64);

import { db } from "@/lib/db";
import { encrypt } from "@/lib/crypto";
import { INVITE_TTL_MS, inviteToProgram, readProgramInvite } from "@/lib/programInvite";

async function clear() {
  await db.email.deleteMany();
  await db.affiliateLink.deleteMany();
  await db.affiliate.deleteMany();
  await db.program.deleteMany();
  await db.merchant.deleteMany();
  await db.owner.deleteMany();
}

describe("program invites", () => {
  let ownerId: string;
  let merchantId: string;
  let program: { id: string; slug: string };

  beforeEach(async () => {
    await clear();
    ownerId = (await db.owner.create({ data: { email: "invite-owner@example.com", passwordHash: "x" } })).id;
    merchantId = (
      await db.merchant.create({
        data: { ownerId, slug: "shop", name: "Shop", domain: "partners.invite.example.com", websiteUrl: "https://invite.example.com" },
      })
    ).id;
    program = await db.program.create({
      data: {
        merchantId,
        slug: "vip",
        name: "VIP",
        defaultCommissionRate: 40,
        commissionDurationType: "FOREVER",
        attributionWindowDays: 60,
        holdingPeriodDays: 30,
        signupOpen: false,
      },
      select: { id: true, slug: true },
    });
  });
  afterAll(async () => {
    await clear();
    await db.$disconnect();
  });

  it("makes a signup link for one email, and sends nothing while email is off", async () => {
    const invite = await inviteToProgram(ownerId, merchantId, program.id, " Vera@Example.com ");
    if ("error" in invite) throw new Error(invite.error);
    expect(invite).toMatchObject({ email: "vera@example.com", emailed: false });
    expect(invite.url).toMatch(/^https:\/\/partners\.invite\.example\.com\/affiliates\/signup\/vip\?invite=i1\./);
    const token = new URL(invite.url).searchParams.get("invite");
    expect(await readProgramInvite(token, merchantId, "vip")).toEqual({ programId: program.id, email: "vera@example.com" });
    expect(await db.email.count()).toBe(0);
    expect(await db.affiliate.count()).toBe(0);
  });

  it("emails the invite when the product has email on, whatever the affiliate email switch says", async () => {
    await db.merchant.update({
      where: { id: merchantId },
      data: { smtpHost: "smtp.example.com", smtpPort: 587, smtpUser: "u", smtpPasswordEnc: encrypt("p"), mailFrom: "hi@example.com", emailAffiliates: false },
    });
    const invite = await inviteToProgram(ownerId, merchantId, program.id, "vera@example.com");
    if ("error" in invite) throw new Error(invite.error);
    expect(invite.emailed).toBe(true);
    const [email] = await db.email.findMany();
    expect(email).toMatchObject({ to: "vera@example.com", subject: "Shop invites you to its affiliate program" });
    expect(email.text).toContain("You earn: 40% of every payment");
    expect(email.text).toContain(invite.url);
    // Who is asking, where the button goes, and that ignoring it is safe.
    expect(email.text).toContain(`The button opens ${new URL(invite.url).host}.`);
    expect(email.text).toContain("nothing is created unless you sign up");
    expect(email.html).toContain("A sale counts for");
    // Inviting again sends again.
    await inviteToProgram(ownerId, merchantId, program.id, "vera@example.com");
    expect(await db.email.count()).toBe(2);
  });

  it("refuses a bad email, someone already in, another product's program and another Owner", async () => {
    expect(await inviteToProgram(ownerId, merchantId, program.id, "nope")).toEqual({ error: "Enter a valid email address" });
    await db.affiliate.create({ data: { merchantId, programId: program.id, email: "in@example.com" } });
    expect(await inviteToProgram(ownerId, merchantId, program.id, "IN@example.com")).toEqual({ error: "in@example.com is already an affiliate of this product" });
    expect(await inviteToProgram(ownerId, merchantId, "other", "x@example.com")).toEqual({ error: "Program not found on this product" });
    const stranger = (await db.owner.create({ data: { email: "invite-stranger@example.com", passwordHash: "x" } })).id;
    await expect(inviteToProgram(stranger, merchantId, program.id, "x@example.com")).rejects.toThrow("Merchant not found");
  });

  it("reads an invite only on its own product and program, and not once it ran out", async () => {
    const now = Date.now();
    const invite = await inviteToProgram(ownerId, merchantId, program.id, "vera@example.com", now);
    if ("error" in invite) throw new Error(invite.error);
    const token = new URL(invite.url).searchParams.get("invite");
    expect(await readProgramInvite(token, "another-product", "vip", now)).toBeNull();
    expect(await readProgramInvite(token, merchantId, "standard", now)).toBeNull();
    expect(await readProgramInvite(token, merchantId, "vip", now + INVITE_TTL_MS + 1)).toBeNull();
    expect(await readProgramInvite(`${token}00`, merchantId, "vip", now)).toBeNull();
    expect(await readProgramInvite("i1.a.b.c", merchantId, "vip", now)).toBeNull();
    expect(await readProgramInvite(undefined, merchantId, "vip", now)).toBeNull();
  });
});
