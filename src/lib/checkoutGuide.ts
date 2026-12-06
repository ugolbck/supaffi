import type { PaymentProvider } from "@prisma/client";
import { REFERRAL_COOKIE, REFERRAL_METADATA_KEY } from "@/lib/referral";

/**
 * What the owner's own checkout code needs, per payment provider: the call
 * that creates a checkout, with the referral cookie passed through in its
 * metadata, and the hosted checkouts the tracking script already covers.
 */
export type CheckoutGuide = {
  /** Wherever that call is made, server side. */
  where: string;
  /** The same, as the next step after the tracking script during onboarding. */
  then: string;
  /** The checkouts the provider builds without the owner's code, which need nothing. */
  hosted: string;
  snippet: string;
  /** The same two facts, for the assistant prompt, and how a discount is applied there. */
  prompt: { provider: string; hosted: string; discount: string };
};

function snippet(call: string): string {
  return `const referralToken = cookies.get("${REFERRAL_COOKIE}");

await ${call}({
  // ...your existing options
  metadata: {
    // ...your existing metadata
    ...(referralToken && { ${REFERRAL_METADATA_KEY}: referralToken }),
  },
});`;
}

const GUIDES: Record<PaymentProvider, CheckoutGuide> = {
  STRIPE: {
    where: "Add this where your server creates the Stripe checkout session.",
    then: "Then add this where your server creates the Stripe checkout session.",
    hosted: "Skip this if you only use Stripe Payment Links, buy buttons or pricing tables.",
    snippet: snippet("stripe.checkout.sessions.create"),
    prompt: {
      provider: "Stripe Checkout",
      hosted: "Stripe Payment Links, buy buttons or pricing tables",
      discount: "discounts: [{ promotion_code: ref }]",
    },
  },
  POLAR: {
    where: "Add this where your server creates the Polar checkout session.",
    then: "Then add this where your server creates the Polar checkout session.",
    hosted: "Skip this if you only use Polar checkout links.",
    snippet: snippet("polar.checkouts.create"),
    prompt: { provider: "Polar checkout", hosted: "Polar checkout links", discount: "discount_id: ref" },
  },
};

export function checkoutGuideFor(provider: PaymentProvider): CheckoutGuide {
  return GUIDES[provider];
}
