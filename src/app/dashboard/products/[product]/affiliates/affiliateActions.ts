"use server";

import { revalidatePath } from "next/cache";
import { requireOwner } from "@/app/requireOwner";
import { decideAffiliate, updateAffiliate } from "@/lib/affiliate";
import { validCustomRate } from "@/lib/affiliateInput";
import { inviteToProgram } from "@/lib/programInvite";
import { createAffiliateResetLink } from "@/lib/affiliatePassword";
import { addPromoCode, issuePromoCode, turnOffPromoCode, type PromoCodeResult } from "@/lib/promoCode";

/**
 * The writes the affiliate sheet makes: which program someone is in, what
 * they are paid, their password link and their promo codes.
 */

export async function changeProgramAction(
  product: { id: string; slug: string },
  affiliateId: string,
  formData: FormData
): Promise<void> {
  const ownerId = await requireOwner();
  const programId = String(formData.get("programId") ?? "").trim();
  // An empty id is refused by updateAffiliate, and the select always carries a
  // real one, so nothing is left to do here but ignore a submit that does not.
  if (programId === "") return;
  await updateAffiliate(ownerId, product.id, affiliateId, { programId });
  revalidatePath(`/dashboard/products/${product.slug}/affiliates`);
}

export async function setCustomRateAction(
  product: { id: string; slug: string },
  affiliateId: string,
  formData: FormData
): Promise<void> {
  const ownerId = await requireOwner();

  // "Use default" carries its own field. Reading an empty `rate` instead
  // would never fire: the button and the input share a form, and the value
  // already typed into the input is the one FormData hands back.
  if (formData.get("intent") === "default") {
    await updateAffiliate(ownerId, product.id, affiliateId, { customCommissionRate: null });
    revalidatePath(`/dashboard/products/${product.slug}/affiliates`);
    return;
  }

  const raw = String(formData.get("rate") ?? "").trim();
  if (raw === "") return;
  const rate = Number(raw);
  if (!validCustomRate(rate)) return;
  await updateAffiliate(ownerId, product.id, affiliateId, { customCommissionRate: rate });
  revalidatePath(`/dashboard/products/${product.slug}/affiliates`);
}

/**
 * A one-time link for this affiliate to set a password, for the Owner to send
 * them. Answers the token only; the sheet builds the URL on the product's
 * affiliate domain, where the link has to be opened.
 */
export async function createPasswordLinkAction(
  product: { id: string },
  affiliateId: string
): Promise<{ token: string } | { error: string }> {
  const ownerId = await requireOwner();
  const token = await createAffiliateResetLink(ownerId, product.id, affiliateId);
  return token ? { token } : { error: "Affiliate not found" };
}

/** Gives the affiliate a Stripe promotion code, looked up by its text. */
export type PromoCodeActionError = { error: string; keyLacksPermission?: true } | null;

async function promoCodeWrite(
  product: { id: string; slug: string },
  write: (ownerId: string) => Promise<PromoCodeResult>
): Promise<PromoCodeActionError> {
  const result = await write(await requireOwner());
  if (!result.ok) return { error: result.error, keyLacksPermission: result.keyLacksPermission };
  revalidatePath(`/dashboard/products/${product.slug}/affiliates`);
  return null;
}

/** Links a code that already exists in Stripe. */
export async function addPromoCodeAction(
  product: { id: string; slug: string },
  affiliateId: string,
  code: string
): Promise<PromoCodeActionError> {
  return promoCodeWrite(product, (ownerId) => addPromoCode(ownerId, product.id, affiliateId, code));
}

/** Creates the affiliate's code in Stripe from their program's coupon. */
export async function issuePromoCodeAction(
  product: { id: string; slug: string },
  affiliateId: string,
  code: string
): Promise<PromoCodeActionError> {
  return promoCodeWrite(product, (ownerId) => issuePromoCode(ownerId, product.id, affiliateId, code));
}

export async function turnOffPromoCodeAction(
  product: { id: string; slug: string },
  affiliateId: string,
  promoCodeId: string
): Promise<PromoCodeActionError> {
  return promoCodeWrite(product, (ownerId) => turnOffPromoCode(ownerId, product.id, affiliateId, promoCodeId));
}

/**
 * Invites someone to a program by email. Answers whether it was emailed, and
 * the link, which is all there is to share while the product has email off.
 */
export async function inviteAction(
  product: { id: string; slug: string },
  input: { email: string; programId: string }
): Promise<{ error: string } | { email: string; url: string; emailed: boolean }> {
  const ownerId = await requireOwner();
  return inviteToProgram(ownerId, product.id, String(input.programId ?? ""), String(input.email ?? ""));
}

/**
 * The Owner's answer to an application, from the list or the sheet. The
 * sidebar badge counts applications, so the layout is refreshed too.
 */
export async function decideAffiliateAction(
  product: { id: string; slug: string },
  affiliateId: string,
  decision: "approve" | "decline"
): Promise<void> {
  const ownerId = await requireOwner();
  await decideAffiliate(ownerId, product.id, affiliateId, decision === "decline" ? "decline" : "approve");
  revalidatePath("/dashboard", "layout");
}
