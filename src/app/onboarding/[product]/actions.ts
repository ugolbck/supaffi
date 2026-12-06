"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/app/requireOwner";
import {
  getMerchantForOwner,
  updateMerchant,
  connectPaymentProvider,
  markOnboardingComplete,
  setPaymentProvider,
} from "@/lib/merchant";
import { validateProductInput, normalizeDomain, normalizeWebsiteUrl } from "@/lib/productValidation";
import { instanceDomain } from "@/lib/instance";
import { isUniqueConstraintError } from "@/lib/prismaErrors";
import { DomainClaimError } from "@/lib/domainOwnership";
import { stepPath, nextStep, splitSubdomain, rehomeSubdomain, type StepId } from "@/lib/onboarding";
import { createProgram, updateProgram, listProgramsForMerchant } from "@/lib/program";
import { validateProgramInput } from "@/lib/programValidation";
import { stripeKeyWorks } from "@/lib/payments/stripe/keyCheck";
import { connectStripeKey } from "@/lib/payments/stripe/connectKey";
import { connectPolarToken } from "@/lib/payments/polar/connectToken";
import { isLocalDomain } from "@/lib/url";
import { runProductChecks } from "@/lib/checks/product";
import { checkSectionFor } from "@/lib/onboarding";

/**
 * `savedAt` is what closes the inline editor and shows the confirmation. It
 * changes on every successful write, so saving the same value twice still
 * confirms rather than looking like nothing happened.
 */
export type EditResult = { error: string; savedAt?: number };

export async function updateSubdomainAction(
  product: { id: string; slug: string },
  _prev: EditResult,
  formData: FormData
): Promise<EditResult> {
  const ownerId = await requireOwner();
  const merchant = await getMerchantForOwner(ownerId, product.id);
  if (!merchant) redirect("/onboarding");

  // The field only edits the label in front of the root when the stored
  // address sits under the product's own site. Where it does not, on a local
  // instance or for an address set by hand, the whole thing is edited.
  const split = splitSubdomain(merchant.domain, merchant.websiteUrl);
  const raw = String(formData.get("value") ?? "").trim();
  if (!raw) return { error: "Enter a subdomain." };
  if (split && !/^[a-z0-9-]+$/i.test(raw)) {
    return { error: "Letters, numbers and dashes only" };
  }
  const domain = normalizeDomain(split ? `${raw}${split.suffix}` : raw);

  const error = validateProductInput({ name: merchant.name, domain, websiteUrl: merchant.websiteUrl }, instanceDomain());
  if (error) return { error };

  try {
    await updateMerchant(ownerId, product.id, { name: merchant.name, domain, websiteUrl: merchant.websiteUrl });
  } catch (err) {
    if (isUniqueConstraintError(err)) return { error: "Another product already uses that address" };
    if (err instanceof DomainClaimError) return { error: err.message };
    throw err;
  }
  // No revalidate here. Re-rendering the step from the action means the save
  // does not answer until every DNS check has run, which is three seconds of
  // a dead button. The field refreshes the page itself once it has its
  // answer, so the row confirms at once and the checks catch up behind it.
  return { error: "", savedAt: Date.now() };
}

export async function updateProductNameAction(
  product: { id: string; slug: string },
  _prev: EditResult,
  formData: FormData
): Promise<EditResult> {
  const ownerId = await requireOwner();
  const merchant = await getMerchantForOwner(ownerId, product.id);
  if (!merchant) redirect("/onboarding");

  const name = String(formData.get("value") ?? "").trim();
  if (!merchant.domain) return { error: "Set the subdomain first." };
  const error = validateProductInput({ name, domain: merchant.domain, websiteUrl: merchant.websiteUrl }, instanceDomain());
  if (error) return { error };

  await updateMerchant(ownerId, product.id, { name, domain: merchant.domain, websiteUrl: merchant.websiteUrl });
  revalidatePath(stepPath(product.slug, "product"));
  return { error: "", savedAt: Date.now() };
}

/**
 * Correcting the website moves the program's address with it, keeping any
 * label the owner chose. Someone who typed the wrong site during setup was
 * previously stuck with it: the product step redirected away from itself, so
 * there was no screen left that could fix this.
 */
export async function updateProductWebsiteAction(
  product: { id: string; slug: string },
  _prev: EditResult,
  formData: FormData
): Promise<EditResult> {
  const ownerId = await requireOwner();
  const merchant = await getMerchantForOwner(ownerId, product.id);
  if (!merchant) redirect("/onboarding");

  // Rehoming would claim a default address the Owner never chose.
  if (!merchant.domain) return { error: "Set the subdomain first." };
  const websiteUrl = normalizeWebsiteUrl(String(formData.get("value") ?? ""));
  const domain = normalizeDomain(rehomeSubdomain(merchant.domain, merchant.websiteUrl, websiteUrl));
  const error = validateProductInput({ name: merchant.name, domain, websiteUrl }, instanceDomain());
  if (error) return { error };

  try {
    await updateMerchant(ownerId, product.id, { name: merchant.name, domain, websiteUrl });
  } catch (err) {
    if (isUniqueConstraintError(err)) return { error: "Another product already uses that address" };
    if (err instanceof DomainClaimError) return { error: err.message };
    throw err;
  }
  revalidatePath(stepPath(product.slug, "product"));
  // No revalidate here. Re-rendering the step from the action means the save
  // does not answer until every DNS check has run, which is three seconds of
  // a dead button. The field refreshes the page itself once it has its
  // answer, so the row confirms at once and the checks catch up behind it.
  return { error: "", savedAt: Date.now() };
}

export async function updatePaymentProviderAction(
  product: { id: string; slug: string },
  _prev: { error: string },
  formData: FormData
): Promise<{ error: string }> {
  const ownerId = await requireOwner();
  const provider = formData.get("paymentProvider") === "POLAR" ? "POLAR" : "STRIPE";
  if (!(await setPaymentProvider(ownerId, product.id, provider))) {
    return { error: "A key is already saved for this product." };
  }
  revalidatePath(stepPath(product.slug, "product"));
  return { error: "" };
}

export async function saveStripeKeyAction(
  product: { id: string; slug: string },
  _prev: { error: string },
  formData: FormData
): Promise<{ error: string }> {
  const ownerId = await requireOwner();
  const key = String(formData.get("value") ?? "").trim();
  // Checked before it is stored: a key that fails here fails on the screen
  // that can fix it, not on the first sale weeks later.
  const check = await stripeKeyWorks(key);
  if (!check.ok) return { error: check.detail };

  const merchant = await getMerchantForOwner(ownerId, product.id);
  if (!merchant) redirect("/onboarding");

  // Stripe would deliver to an address that answers for no product.
  if (!merchant.domain) return { error: "Set the subdomain first." };

  // Stripe cannot reach a machine on your desk, so a local instance stores
  // the key alone and the step shows the CLI command that forwards events.
  if (isLocalDomain(merchant.domain)) {
    await connectPaymentProvider(ownerId, product.id, { secretKey: key });
    revalidatePath(stepPath(product.slug, "payments"));
    return { error: "" };
  }

  // Creates the endpoint before anything is stored. There is no webhook screen.
  const result = await connectStripeKey(ownerId, { id: product.id, name: merchant.name, domain: merchant.domain }, key);
  if (result.error !== null) return { error: result.error };
  redirect(stepPath(product.slug, nextStep("payments")!));
}

export async function savePolarTokenAction(
  product: { id: string; slug: string },
  _prev: { error: string },
  formData: FormData
): Promise<{ error: string }> {
  const ownerId = await requireOwner();
  const token = String(formData.get("value") ?? "").trim();
  // Checked, and the webhook created in Polar, before anything is stored, so
  // a token that fails is refused on this screen.
  const result = await connectPolarToken(ownerId, product.id, token);
  if (result.error !== null) return { error: result.error };
  redirect(stepPath(product.slug, nextStep("payments")!));
}

export async function saveWebhookSecretAction(
  product: { id: string; slug: string },
  _prev: { error: string },
  formData: FormData
): Promise<{ error: string }> {
  const ownerId = await requireOwner();
  const secret = String(formData.get("value") ?? "").trim();
  if (!secret.startsWith("whsec_")) return { error: "The signing secret starts with whsec_" };
  // A hand-pasted secret belongs to an endpoint Supaffi did not create, so
  // the stored endpoint id is cleared: it must never later delete something
  // the owner made themselves.
  await connectPaymentProvider(ownerId, product.id, { webhookSecret: secret, webhookEndpointId: null });
  revalidatePath(stepPath(product.slug, "payments"));
  return { error: "" };
}

export async function saveTermsAction(
  product: { id: string; slug: string },
  _prev: { error: string },
  formData: FormData
): Promise<{ error: string }> {
  const ownerId = await requireOwner();
  const merchant = await getMerchantForOwner(ownerId, product.id);
  if (!merchant) redirect("/onboarding");
  // The step asks no name: the first program is named after the product,
  // and going back keeps whatever name it has since been given.
  const existing = await listProgramsForMerchant(ownerId, product.id);
  const result = validateProgramInput({
    name: existing[0]?.name ?? merchant.name,
    defaultCommissionRate: String(formData.get("defaultCommissionRate") ?? ""),
    commissionDurationType: String(formData.get("commissionDurationType") ?? ""),
    commissionDurationMonths: String(formData.get("commissionDurationMonths") ?? ""),
    attributionWindowDays: String(formData.get("attributionWindowDays") ?? ""),
    holdingPeriodDays: String(formData.get("holdingPeriodDays") ?? ""),
  });
  if (result.error !== null) return { error: result.error };

  // The onboarding step edits the first program if one exists rather than
  // adding a second, so going back and changing a number does not leave a
  // trail of near identical programs.
  if (existing.length > 0) {
    await updateProgram(ownerId, product.id, existing[0].id, result.parsed);
  } else {
    await createProgram(ownerId, product.id, result.parsed);
  }
  redirect(stepPath(product.slug, "tracking"));
}

/**
 * "Check now": re-runs the step's own section instead of waiting for the
 * next 15 second tick. The section a step names is already run fresh on
 * every render (`checks.ts`), so revalidating the step's own path is enough;
 * there is no separate cache to invalidate here.
 */
export async function recheckAction(product: { id: string; slug: string }, step: StepId): Promise<void> {
  const ownerId = await requireOwner();
  const merchant = await getMerchantForOwner(ownerId, product.id);
  if (!merchant) redirect("/onboarding");
  // Awaited, unlike the render's own run. This is the one moment the Owner
  // asked to be kept waiting, and the button spins while it happens, so
  // coming back with last minute's answer would be a lie.
  const section = checkSectionFor(step);
  if (section) await runProductChecks(ownerId, product.id, { fresh: new Set([section]) });
  revalidatePath(stepPath(product.slug, step));
}

export async function finishOnboardingAction(product: { id: string; slug: string }): Promise<void> {
  const ownerId = await requireOwner();
  await markOnboardingComplete(ownerId, product.id);
  revalidatePath("/dashboard", "layout");
  // The finished modal shows the signup link. With no address or no open
  // program there is no link to show, so the dashboard is the next screen.
  const merchant = await getMerchantForOwner(ownerId, product.id);
  const programs = await listProgramsForMerchant(ownerId, product.id);
  if (!merchant?.domain || !programs.some((p) => p.signupOpen)) redirect(`/dashboard/products/${product.slug}`);
  // Back to the step they were already on, which now renders the finished
  // modal over itself.
  revalidatePath(stepPath(product.slug, "tracking"));
  redirect(stepPath(product.slug, "tracking"));
}
