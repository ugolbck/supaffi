"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/app/requireOwner";
import {
  updateMerchant,
  deleteMerchant,
  connectPaymentProvider,
  getMerchantForOwner,
  getIntegrationStatus,
  ImportRunningError,
  type ProductRef,
} from "@/lib/merchant";
import { validateProductInput, normalizeDomain, normalizeWebsiteUrl } from "@/lib/productValidation";
import { instanceDomain } from "@/lib/instance";
import { isUniqueConstraintError } from "@/lib/prismaErrors";
import { DomainClaimError } from "@/lib/domainOwnership";
import { proveDomain } from "@/lib/domainProof";
import { stripeKeyWorks } from "@/lib/payments/stripe/keyCheck";
import { connectPolarToken } from "@/lib/payments/polar/connectToken";
import { upgradeMerchantWebhookEvents } from "@/lib/payments/stripe/endpointUpkeep";
import { connectStripeKey } from "@/lib/payments/stripe/connectKey";
import { isLocalDomain } from "@/lib/url";
import { paymentProviderFor } from "@/lib/payments";

/**
 * Everything the settings page can change: the product's own details, the
 * three credentials it holds, and the product itself.
 *
 * Each replace action checks the credential before it stores it, the same way
 * onboarding does, so a key that does not work fails on the screen that can
 * fix it rather than on the first sale weeks later. They redirect back to
 * settings instead of forward into the next onboarding step, which is the one
 * thing that separates them from their onboarding twins.
 *
 * Each redirect names the section it just changed. `runProductChecks` serves a
 * section it ran less than a minute ago from its cache, so without this the
 * light for the very thing that was just fixed can still read "not connected"
 * on the page the owner lands on.
 */

/** The settings URL, optionally asking for one section of checks to be re-run. */
const settings = (slug: string, fresh?: "dns" | "payments") =>
  `/dashboard/products/${slug}/settings${fresh ? `?fresh=${fresh}` : ""}`;

type ProductFormState = { error: string; values?: { name: string; domain: string; websiteUrl: string } };

export async function updateProductAction(
  product: ProductRef,
  _prev: ProductFormState,
  formData: FormData
): Promise<ProductFormState> {
  const ownerId = await requireOwner();
  const input = {
    name: String(formData.get("name") ?? "").trim(),
    domain: normalizeDomain(String(formData.get("domain") ?? "")),
    websiteUrl: normalizeWebsiteUrl(String(formData.get("websiteUrl") ?? "")),
  };
  // A refusal hands back what was typed, so the form shows it again instead
  // of resetting to the saved values.
  const error = validateProductInput(input, instanceDomain());
  if (error) return { error, values: input };
  const before = await getMerchantForOwner(ownerId, product.id);
  if (!before) redirect("/dashboard");
  let live: boolean;
  try {
    ({ live } = await updateMerchant(ownerId, product.id, input));
  } catch (err) {
    if (isUniqueConstraintError(err)) return { error: "Another product already uses that subdomain", values: input };
    if (err instanceof DomainClaimError) return { error: err.message, values: input };
    throw err;
  }
  // The payment provider finds the product by the address it delivers to, so
  // a new subdomain has to reach the endpoint too, or every sale after this
  // is lost.
  const moveEndpoint = paymentProviderFor(before).moveWebhookEndpoint;
  // A domain still waiting for proof is not served yet, so the endpoint stays
  // on the one that is and moves when the new one is proven (proveDomain).
  const moved = input.domain === before.domain || !moveEndpoint || !live ? "none" : await moveEndpoint(product.id);
  // The sidebar and the product switcher are rendered by the dashboard layout,
  // which a soft navigation reuses from cache.
  revalidatePath("/dashboard", "layout");
  const target = settings(product.slug, "dns");
  redirect(moved === "manual" ? `${target}&webhook=manual` : target);
}

/** "Check" beside the domain's verification row: looks for its TXT record now. */
export async function verifyDomainAction(product: ProductRef): Promise<void> {
  const ownerId = await requireOwner();
  const ownership = await proveDomain(ownerId, product.id);
  const target = settings(product.slug, "dns");
  redirect(ownership?.webhook === "manual" ? `${target}&webhook=manual` : target);
}

/** "Check now" under the subdomain's lights: lands back with them re-run. */
export async function recheckDnsAction(product: ProductRef): Promise<void> {
  const ownerId = await requireOwner();
  if (!(await getMerchantForOwner(ownerId, product.id))) redirect("/dashboard");
  redirect(settings(product.slug, "dns"));
}

export async function replaceStripeKeyAction(
  product: ProductRef,
  _prev: { error: string },
  formData: FormData
): Promise<{ error: string }> {
  const ownerId = await requireOwner();
  const key = String(formData.get("value") ?? "").trim();
  const check = await stripeKeyWorks(key);
  if (!check.ok) return { error: check.detail };
  const merchant = await getMerchantForOwner(ownerId, product.id);
  if (!merchant) redirect("/dashboard");
  // Connecting with no webhook yet: the endpoint is created the way
  // onboarding does it, or the key would be stored and no sale would arrive.
  const { webhook } = await getIntegrationStatus(ownerId, product.id);
  if (!webhook && merchant.domain && !isLocalDomain(merchant.domain)) {
    const result = await connectStripeKey(ownerId, { id: product.id, name: merchant.name, domain: merchant.domain }, key);
    if (result.error !== null) return { error: result.error };
    redirect(settings(product.slug, "payments"));
  }
  await connectPaymentProvider(ownerId, product.id, { secretKey: key });
  // A new key is the fix for a key that could not update the endpoint, so
  // the upgrade runs again now rather than leaving the light red until the
  // next start. It never throws.
  await upgradeMerchantWebhookEvents(product.id);
  redirect(settings(product.slug, "payments"));
}

export async function replacePolarTokenAction(
  product: ProductRef,
  _prev: { error: string },
  formData: FormData
): Promise<{ error: string }> {
  const ownerId = await requireOwner();
  const token = String(formData.get("value") ?? "").trim();
  // A token for another Polar organization or environment gets its own
  // webhook, see connectPolarToken.
  const result = await connectPolarToken(ownerId, product.id, token);
  if (result.error !== null) return { error: result.error };
  redirect(settings(product.slug, "payments"));
}

export async function replaceWebhookSecretAction(
  product: ProductRef,
  _prev: { error: string },
  formData: FormData
): Promise<{ error: string }> {
  const ownerId = await requireOwner();
  const secret = String(formData.get("value") ?? "").trim();
  if (!secret.startsWith("whsec_")) return { error: "The signing secret starts with whsec_" };
  // A pasted secret may belong to an endpoint the owner made by hand, so the
  // stored id is cleared, as onboarding does: a later subdomain change must
  // not move Supaffi's old endpoint while this one keeps the old address.
  await connectPaymentProvider(ownerId, product.id, { webhookSecret: secret, webhookEndpointId: null });
  // Same reason as the key: a recreated endpoint is the fix for a missing one.
  // Only Stripe's endpoint is upgraded here; it skips any other product.
  await upgradeMerchantWebhookEvents(product.id);
  redirect(settings(product.slug, "payments"));
}

export async function deleteProductAction(
  product: ProductRef,
  _prev: { error: string },
  formData: FormData
): Promise<{ error: string }> {
  const ownerId = await requireOwner();
  const merchant = await getMerchantForOwner(ownerId, product.id);
  if (!merchant) redirect("/dashboard");
  // Typing the name is the confirmation. A dialog button alone is one
  // misclick from a year of commission history.
  if (String(formData.get("confirm") ?? "") !== merchant.name) {
    return { error: "Type the product's name exactly to delete it." };
  }
  try {
    await deleteMerchant(ownerId, product.id);
  } catch (err) {
    if (err instanceof ImportRunningError) return { error: err.message };
    throw err;
  }
  revalidatePath("/dashboard", "layout");
  redirect("/dashboard");
}
