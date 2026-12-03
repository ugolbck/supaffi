import { db } from "@/lib/db";
import { windowLimit } from "@/lib/rateLimit";
import type { ApiKeyPrincipal } from "@/lib/apiKey";

// What every tool shares: who is asking, how a product is named, and how an
// answer or a refusal goes back to the assistant.

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/** A refusal the assistant should read and act on, worded for it. */
export class ToolError extends Error {}

export function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 1) }] };
}

/**
 * Runs a tool and turns what it throws into an answer. The ownership checks
 * in src/lib throw plain `Error`s with a sentence meant for a person ("Merchant
 * not found", "Flagged commission not found"); those go back as they are.
 * Anything else (a database error, a bug) goes back as a generic line and is
 * logged here, so no internal detail reaches the assistant.
 */
export async function run(work: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await work());
  } catch (err) {
    if (err instanceof ToolError || (err instanceof Error && err.constructor === Error)) {
      return { content: [{ type: "text", text: err.message.replace(/^Merchant/, "Product") }], isError: true };
    }
    console.error("mcp tool failed", err);
    return { content: [{ type: "text", text: "Something went wrong on the server. Try again." }], isError: true };
  }
}

/** A product of this Owner's, named by its id or its slug. */
export async function ownedProduct(
  ownerId: string,
  ref: string
): Promise<{ id: string; slug: string; name: string; domain: string | null; websiteUrl: string }> {
  const product = await db.merchant.findFirst({
    where: { ownerId, OR: [{ id: ref }, { slug: ref }] },
    select: { id: true, slug: true, name: true, domain: true, websiteUrl: true },
  });
  if (!product) throw new ToolError("Product not found. Call list_products for the ids and slugs.");
  return product;
}

// Writes have a budget of their own, tighter than the endpoint's request
// limit, so a runaway loop in an assistant cannot rewrite a whole program in
// a minute. Keyed by key id, which only a valid key reaches.
const writes = windowLimit({ name: "mcp-writes", windowMs: 60_000, max: 30, maxTracked: 5_000 });

export function takeWrite(principal: ApiKeyPrincipal, now = Date.now()): void {
  if (!writes.allows(principal.keyId, now)) {
    throw new ToolError("Too many changes in a minute with this key. Wait a minute and try again.");
  }
  writes.hit(principal.keyId, now);
}

// Invites send email from the product's own mail server, so an assistant
// gets a daily number per Owner on top of the write budget.
const invites = windowLimit({ name: "mcp-invites", windowMs: 24 * 60 * 60_000, max: 50, maxTracked: 5_000 });

export function takeInvite(ownerId: string, now = Date.now()): void {
  if (!invites.allows(ownerId, now)) {
    throw new ToolError("This account sent 50 invites through an assistant today. Send more from the Affiliates page.");
  }
  invites.hit(ownerId, now);
}

/** Test seam. */
export function resetWriteLimit(): void {
  writes.reset();
  invites.reset();
}
