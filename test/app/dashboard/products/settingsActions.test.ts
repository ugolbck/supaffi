// Connecting Stripe from Settings on a product with no webhook creates the
// webhook too, as onboarding does: a key stored alone receives no sales.
// Stripe is stubbed; the rows are real.
//
// Destructive: clears Merchant and Owner. Runs against the scratch DATABASE_URL.
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

const session = { user: { id: "", role: "owner" } };
vi.mock("@/lib/auth", () => ({ auth: async () => session }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));
vi.mock("@/lib/payments/stripe/keyCheck", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payments/stripe/keyCheck")>()),
  stripeKeyWorks: async () => ({ ok: true, detail: "ok" }),
}));
const createEndpoint = vi.fn();
vi.mock("@/lib/payments/stripe/webhookEndpoint", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payments/stripe/webhookEndpoint")>()),
  createWebhookEndpoint: (...args: unknown[]) => createEndpoint(...args),
}));
vi.mock("@/lib/payments/stripe/endpointUpkeep", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payments/stripe/endpointUpkeep")>()),
  upgradeMerchantWebhookEvents: vi.fn(),
}));

import { db } from "@/lib/db";
import { decrypt, encrypt } from "@/lib/crypto";
import { replaceStripeKeyAction } from "@/app/dashboard/products/[product]/settings/settingsActions";

let product: { id: string; slug: string };
let domain: string;

beforeEach(async () => {
  createEndpoint.mockReset();
  await db.merchant.deleteMany();
  await db.owner.deleteMany();
  const owner = await db.owner.create({ data: { email: `o-${crypto.randomUUID()}@example.com`, passwordHash: "x" } });
  session.user.id = owner.id;
  domain = `${crypto.randomUUID()}.example.com`;
  const merchant = await db.merchant.create({
    data: { ownerId: owner.id, slug: crypto.randomUUID(), name: "Acme", domain, websiteUrl: "https://acme.example.com" },
  });
  product = { id: merchant.id, slug: merchant.slug };
});

afterAll(async () => {
  await db.merchant.deleteMany();
  await db.owner.deleteMany();
  await db.$disconnect();
});

async function connect(key: string): Promise<string> {
  const form = new FormData();
  form.set("value", key);
  try {
    return JSON.stringify(await replaceStripeKeyAction(product, { error: "" }, form));
  } catch (error) {
    return (error as Error).message;
  }
}

const stored = () => db.merchant.findUniqueOrThrow({ where: { id: product.id } });

describe("replaceStripeKeyAction", () => {
  it("creates the webhook when connecting a product that has none", async () => {
    createEndpoint.mockResolvedValue({ ok: true, id: "we_1", secret: "whsec_1" });
    expect(await connect("rk_test_1")).toBe(`redirect:/dashboard/products/${product.slug}/settings?fresh=payments`);
    expect(createEndpoint).toHaveBeenCalledWith(expect.objectContaining({ secretKey: "rk_test_1", productName: "Acme" }));
    const m = await stored();
    expect(decrypt(m.paymentKeyEnc!)).toBe("rk_test_1");
    expect(decrypt(m.webhookSecretEnc!)).toBe("whsec_1");
    expect(m.webhookEndpointId).toBe("we_1");
  });

  it("stores nothing when the key cannot create the webhook", async () => {
    createEndpoint.mockResolvedValue({ ok: false, reason: "permission", detail: "no" });
    expect(await connect("rk_test_1")).toBe(
      JSON.stringify({ error: "That key is missing a permission. Create it from the button above." })
    );
    expect((await stored()).paymentKeyEnc).toBeNull();
  });

  it("only replaces the key when a webhook is already there", async () => {
    await db.merchant.update({ where: { id: product.id }, data: { webhookSecretEnc: encrypt("whsec_own") } });
    await connect("rk_test_2");
    expect(createEndpoint).not.toHaveBeenCalled();
    const m = await stored();
    expect(decrypt(m.paymentKeyEnc!)).toBe("rk_test_2");
    expect(decrypt(m.webhookSecretEnc!)).toBe("whsec_own");
  });
});
