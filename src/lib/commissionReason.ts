/**
 * The one place that turns a stored voidReason / flagReason into words. Both
 * fields are internal tokens written by the worker and by owner actions;
 * nothing else should print them raw. Unrecognised input returns null so the
 * caller can show the row with no claim attached rather than a raw token.
 */

export type Audience = "owner" | "affiliate";

const DEFAULT_OWNER_VOID = "voided by owner";

export function voidReasonText(reason: string | null, audience: Audience): string | null {
  if (!reason) return null;

  switch (reason) {
    case "refund":
      return audience === "affiliate" ? "The customer was refunded" : "Refunded to the customer";
    case "partial refund":
      return audience === "affiliate"
        ? "Part of the sale was refunded"
        : "Reduced, part of the sale was refunded";
    case "chargeback":
      return audience === "affiliate" ? "The customer disputed the payment" : "Chargeback lost";
    case "confirmed self-referral":
      return audience === "affiliate"
        ? "Your own purchase"
        : "You confirmed they bought through their own link";
    case "confirmed fraud":
      return audience === "affiliate" ? "Removed by the program owner" : "You confirmed the sale as fraud";
    case DEFAULT_OWNER_VOID:
      return audience === "affiliate" ? "Removed by the program owner" : "Cancelled by you";
    case "refund after payout":
      // Written once, by the migration that voided every adjustment row a
      // refund or lost chargeback had left waiting to come off a payout.
      return audience === "affiliate"
        ? "Removed by the program owner"
        : "Refunded after you paid it. Not deducted.";
    default:
      // A free-text reason the owner typed on the void form: private to
      // them, so the affiliate gets the generic line and the owner sees
      // their own note verbatim.
      return audience === "affiliate" ? "Removed by the program owner" : reason;
  }
}

/**
 * Whether a flag says the affiliate may have bought from themselves, as
 * opposed to a sale held for another reason (src/lib/worker/heldSale.ts).
 * Confirming one is a self referral; confirming the other is fraud.
 */
export function isSelfReferralFlag(reason: string | null): boolean {
  return reason === "card" || Boolean(reason?.startsWith("email:"));
}

export function flagReasonText(reason: string | null): { title: string; evidence: string[] } | null {
  if (!reason) return null;

  if (reason.startsWith("disposable:")) {
    const buyer = reason.slice("disposable:".length);
    if (buyer) return { title: "The buyer used a throwaway email address", evidence: [`Buyer ${buyer}`] };
  }

  if (reason.startsWith("affiliate:")) {
    const buyer = reason.slice("affiliate:".length);
    if (buyer) return { title: "The buyer is another of your affiliates", evidence: [`Buyer ${buyer}`] };
  }

  if (reason === "card") {
    return { title: "The buyer paid with a card the affiliate has used", evidence: [] };
  }

  if (reason.startsWith("email:")) {
    const rest = reason.slice("email:".length);
    const spaceAt = rest.indexOf(" ");
    if (spaceAt > 0 && spaceAt < rest.length - 1) {
      const buyer = rest.slice(0, spaceAt);
      const affiliate = rest.slice(spaceAt + 1);
      return {
        title: "The buyer used the affiliate's own email address",
        evidence: [`Buyer ${buyer}`, `Affiliate ${affiliate}`],
      };
    }
  }

  return null;
}
