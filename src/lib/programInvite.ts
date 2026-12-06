import { db } from "@/lib/db";
import { assertOwnsMerchant } from "@/lib/ownership";
import { validateSignupInput } from "@/lib/affiliateInput";
import { emailProgramInvite } from "@/lib/notify";
import { seal, unseal } from "@/lib/sealed";
import { originFor } from "@/lib/url";

// The Owner inviting someone to join a program. An invite is a link to the
// program's signup page, for one email address, that opens even while the
// program's signup is closed. The person signs up there as anyone does,
// choosing their own password and link; no account exists until they do.
// Nothing is stored: the link carries the invite sealed with the master key.

export const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const KIND = "i1";

type Sealed = { m: string; p: string; e: string; x: number };

export type ProgramInvite = { programId: string; email: string };

/**
 * Makes the invite link and emails it when the product has email on
 * (`emailed`). The link comes back either way, for the Owner to share however
 * they like.
 */
export async function inviteToProgram(
  ownerId: string,
  merchantId: string,
  programId: string,
  rawEmail: string,
  now = Date.now()
): Promise<{ error: string } | { email: string; url: string; emailed: boolean }> {
  await assertOwnsMerchant(ownerId, merchantId);
  const checked = validateSignupInput({ name: "-", email: rawEmail });
  if (checked.error !== null) return { error: checked.error };
  const { email } = checked;

  const program = await db.program.findFirst({
    where: { id: programId, merchantId },
    select: { id: true, slug: true, merchant: { select: { domain: true } } },
  });
  if (!program) return { error: "Program not found on this product" };
  const domain = program.merchant.domain;
  if (!domain) return { error: "Set the product's subdomain in Settings first." };
  const existing = await db.affiliate.findUnique({ where: { merchantId_email: { merchantId, email } }, select: { id: true } });
  if (existing) return { error: `${email} is already an affiliate of this product` };

  const token = seal(KIND, { m: merchantId, p: program.id, e: email, x: now + INVITE_TTL_MS } satisfies Sealed);
  const url = `${originFor(domain)}/affiliates/signup/${program.slug}?invite=${token}`;
  const emailed = await emailProgramInvite(merchantId, program.id, email, url);
  return { email, url, emailed };
}

/**
 * The invite a signup link carries, when it is one for this product's program
 * and has not run out. Null for anything else, which the signup page treats
 * as no invite at all.
 */
export async function readProgramInvite(
  token: unknown,
  merchantId: string,
  programSlug: string,
  now = Date.now()
): Promise<ProgramInvite | null> {
  const invite = unseal<Sealed>(KIND, token);
  if (!invite || invite.m !== merchantId || typeof invite.x !== "number" || invite.x < now) return null;
  const program = await db.program.findFirst({ where: { id: invite.p, merchantId, slug: programSlug }, select: { id: true } });
  return program ? { programId: program.id, email: invite.e } : null;
}
