import { connectPaymentProvider, getWebhookEndpointId } from "@/lib/merchant";
import { createWebhookEndpoint } from "@/lib/payments/stripe/webhookEndpoint";
import { webhookEndpointUrl } from "@/lib/payments/stripe/webhookLink";

/**
 * Stores a checked Stripe key for a product on a public subdomain, creating
 * Supaffi's webhook endpoint with it first when the product has none. One
 * path for onboarding and for connecting from settings, so a key saved from
 * either one receives sales.
 *
 * The endpoint is created before anything is stored, with the key the owner
 * just pasted. A key that cannot create it is refused, on the screen with the
 * button that makes a right one, rather than stored and left without sales.
 */
export async function connectStripeKey(
  ownerId: string,
  merchant: { id: string; name: string; domain: string },
  key: string
): Promise<{ error: string } | { error: null }> {
  const existingEndpoint = await getWebhookEndpointId(ownerId, merchant.id);
  if (existingEndpoint) {
    await connectPaymentProvider(ownerId, merchant.id, { secretKey: key });
    return { error: null };
  }
  const created = await createWebhookEndpoint({
    secretKey: key,
    url: webhookEndpointUrl(merchant.domain),
    productName: merchant.name,
  });
  if (!created.ok) {
    return {
      error:
        created.reason === "permission"
          ? "That key is missing a permission. Create it from the button above."
          : created.detail,
    };
  }
  await connectPaymentProvider(ownerId, merchant.id, {
    secretKey: key,
    webhookSecret: created.secret,
    webhookEndpointId: created.id,
  });
  return { error: null };
}
