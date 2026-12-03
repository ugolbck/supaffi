// Saving whether a program applies its discount through affiliate links, from
// the program form. Only with a discount; a form without the discount field
// leaves both settings as they are.
//
// Destructive on its own rows only. Runs against the scratch DATABASE_URL.
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

const session = { user: { id: "", role: "owner" as const } };
vi.mock("@/lib/auth", () => ({ auth: async () => session }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));

import { db } from "@/lib/db";
import { updateProgramAction } from "@/app/dashboard/products/[product]/programs/programActions";
import { NO_DISCOUNT } from "@/lib/programValidation";

const tag = crypto.randomUUID().slice(0, 8);
let product: { id: string; slug: string };
let programId: string;

const TERMS = {
  name: "Partners",
  defaultCommissionRate: "20",
  commissionDurationType: "FOREVER",
  commissionDurationMonths: "",
  attributionWindowDays: "60",
  holdingPeriodDays: "30",
};

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries({ ...TERMS, ...fields })) data.set(key, value);
  return data;
}

async function save(fields: Record<string, string>) {
  try {
    await updateProgramAction(product, programId, { error: "" }, form(fields));
  } catch (err) {
    if (!(err as Error).message.startsWith("redirect:")) throw err;
  }
  return db.program.findUniqueOrThrow({ where: { id: programId }, select: { discountRef: true, linkDiscount: true, discountBanner: true } });
}

async function cleanUp() {
  const owners = await db.owner.findMany({ where: { email: { endsWith: `-${tag}@example.com` } }, select: { id: true } });
  const ownerIds = owners.map((o) => o.id);
  await db.program.deleteMany({ where: { merchant: { ownerId: { in: ownerIds } } } });
  await db.merchant.deleteMany({ where: { ownerId: { in: ownerIds } } });
  await db.owner.deleteMany({ where: { id: { in: ownerIds } } });
}

describe("the program form's link discount", () => {
  beforeEach(async () => {
    await cleanUp();
    const owner = await db.owner.create({ data: { email: `owner-${tag}@example.com`, passwordHash: "x" } });
    session.user = { id: owner.id, role: "owner" };
    const merchant = await db.merchant.create({
      data: {
        slug: `shop-${tag}`,
        ownerId: owner.id,
        name: "Shop",
        domain: `partners-${tag}.example.com`,
        websiteUrl: "https://shop.example.com",
        paymentKeyEnc: "x",
      },
    });
    product = { id: merchant.id, slug: merchant.slug };
    // The coupon is already the program's, so saving it again asks Stripe nothing.
    const program = await db.program.create({
      data: {
        slug: `partners-${tag}`,
        merchantId: merchant.id,
        ...TERMS,
        defaultCommissionRate: 20,
        commissionDurationType: "FOREVER",
        commissionDurationMonths: null,
        attributionWindowDays: 60,
        holdingPeriodDays: 30,
        discountRef: "coupon_20",
        discountLabel: "20% off for 3 months",
      },
    });
    programId = program.id;
  });

  afterAll(async () => {
    await cleanUp();
    await db.$disconnect();
  });

  it("turns on applying the discount through links, with the banner", async () => {
    expect(await save({ discountRef: "coupon_20", linkDiscount: "on", discountBanner: "on" })).toEqual({
      discountRef: "coupon_20",
      linkDiscount: true,
      discountBanner: true,
    });
  });

  it("keeps the banner off unless links apply the discount", async () => {
    expect(await save({ discountRef: "coupon_20", discountBanner: "on" })).toMatchObject({ linkDiscount: false, discountBanner: false });
  });

  it("turns both off with the discount", async () => {
    await save({ discountRef: "coupon_20", linkDiscount: "on", discountBanner: "on" });

    expect(await save({ discountRef: NO_DISCOUNT, linkDiscount: "on", discountBanner: "on" })).toEqual({
      discountRef: null,
      linkDiscount: false,
      discountBanner: false,
    });
  });

  it("turns them off when their boxes are unticked", async () => {
    await save({ discountRef: "coupon_20", linkDiscount: "on", discountBanner: "on" });

    expect(await save({ discountRef: "coupon_20" })).toMatchObject({ linkDiscount: false, discountBanner: false });
  });

  it("leaves both as they are when the form had no discount field", async () => {
    await save({ discountRef: "coupon_20", linkDiscount: "on", discountBanner: "on" });

    expect(await save({})).toEqual({ discountRef: "coupon_20", linkDiscount: true, discountBanner: true });
  });
});
