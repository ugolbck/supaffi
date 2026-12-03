import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { db } from "@/lib/db";
import { handleMcpRequest } from "@/lib/mcp/endpoint";

process.env.MASTER_ENCRYPTION_KEY ??= "0".repeat(64);

export const MCP_URL = "https://admin.example.com/api/mcp";

export async function clearAll() {
  await db.email.deleteMany();
  await db.commission.deleteMany();
  await db.payout.deleteMany();
  await db.referredSubscription.deleteMany();
  await db.click.deleteMany();
  await db.affiliatePromoCode.deleteMany();
  await db.affiliateLoginToken.deleteMany();
  await db.affiliateLink.deleteMany();
  await db.retiredLinkCode.deleteMany();
  await db.affiliate.deleteMany();
  await db.program.deleteMany();
  await db.webhookEvent.deleteMany();
  await db.import.deleteMany();
  await db.merchant.deleteMany();
  await db.apiKey.deleteMany();
  await db.owner.deleteMany();
}

/** An Owner with one product, two programs and one affiliate in the first. */
export async function seedOwner(label: string) {
  const owner = await db.owner.create({ data: { email: `${label}-${crypto.randomUUID()}@example.com`, passwordHash: "x" } });
  const merchant = await db.merchant.create({
    data: {
      ownerId: owner.id,
      slug: `${label}-shop`,
      name: `${label} shop`,
      domain: `partners.${label}-${crypto.randomUUID().slice(0, 8)}.example.com`,
      websiteUrl: `https://${label}.example.com`,
    },
  });
  const program = (name: string, signupOpen = true) =>
    db.program.create({
      data: {
        merchantId: merchant.id,
        slug: name.toLowerCase(),
        name,
        defaultCommissionRate: 20,
        commissionDurationType: "FOREVER",
        attributionWindowDays: 60,
        holdingPeriodDays: 30,
        signupOpen,
      },
    });
  const standard = await program("Standard");
  const vip = await program("VIP", false);
  const affiliate = await db.affiliate.create({
    data: {
      merchantId: merchant.id,
      programId: standard.id,
      email: `alice-${label}@example.com`,
      name: "Alice",
      links: { create: { code: `alice-${label}-${crypto.randomUUID().slice(0, 6)}`, isPrimary: true } },
    },
  });
  return { ownerId: owner.id, merchant, standard, vip, affiliate };
}

/** A flagged commission on the affiliate, with the click it came from. */
export async function seedCommission(merchantId: string, affiliateId: string, programId: string, status: "FLAGGED" | "PENDING" = "FLAGGED") {
  const click = await db.click.create({
    data: { affiliateId, programId, referralToken: crypto.randomUUID(), expiresAt: new Date(Date.now() + 86_400_000) },
  });
  return db.commission.create({
    data: {
      merchantId,
      affiliateId,
      clickId: click.id,
      paymentRef: `in_${crypto.randomUUID()}`,
      amount: 10,
      saleAmount: 50,
      currency: "usd",
      status,
      flagReason: status === "FLAGGED" ? "card" : null,
      payableAt: new Date(Date.now() - 1000),
    },
  });
}

/** An MCP client of the endpoint, sending `key`, with the real SDK on the other side. */
export async function connect(key: string | null, canUse: (ownerId: string) => Promise<boolean> = async () => true) {
  const client = new Client({ name: "test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: key ? { headers: { Authorization: `Bearer ${key}` } } : undefined,
    fetch: (url, init) => handleMcpRequest(new Request(url, init), canUse),
  });
  await client.connect(transport);
  return client;
}

/** The JSON a tool answered, or its error text. */
export async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[])[0]?.text ?? "";
  if (result.isError) return { error: text };
  return { data: JSON.parse(text) };
}

/** A raw JSON-RPC POST, for what a client library would refuse to send. */
export function post(key: string | null, body: unknown, headers: Record<string, string> = {}) {
  return handleMcpRequest(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    async () => true
  );
}
