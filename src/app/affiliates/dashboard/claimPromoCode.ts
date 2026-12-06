"use server";

import { revalidatePath } from "next/cache";
import { requireAffiliate } from "@/app/affiliates/requireAffiliate";
import { claimPromoCode } from "@/lib/promoCode";
import type { PromoFailureReason } from "@/lib/payments/types";

// The refusals the Affiliate can act on, by the reason the code path gives.
// Anything else (a key, the provider, the program's discount) is the Owner's
// to fix.
const AFFILIATE_ERRORS: Partial<Record<PromoFailureReason, string>> = {
  taken: "That code is taken",
  format: "Use 3 to 20 letters or numbers",
  hasCode: "There is already a code",
  refused: "That code can't be used. Try another.",
  unreachable: "Codes aren't available right now. Try again in a minute.",
};

/**
 * The Affiliate claiming their code from the Overview. Only a refusal they can
 * fix is passed on; anything else says to ask the program's owner, never
 * about keys, permissions or the provider.
 */
export async function claimPromoCodeAction(code: string): Promise<{ error: string } | null> {
  const { affiliateId, merchant } = await requireAffiliate();
  const result = await claimPromoCode(affiliateId, code);
  if (!result.ok) {
    return {
      error:
        (result.reason && AFFILIATE_ERRORS[result.reason]) ??
        `Codes aren't available right now. Ask ${merchant.name || "the program owner"}.`,
    };
  }
  revalidatePath("/affiliates/dashboard", "layout");
  return null;
}
