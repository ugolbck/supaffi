"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireOwner } from "@/app/requireOwner";
import { createProgram, programDiscount, updateProgram } from "@/lib/program";
import { NO_DISCOUNT, validateProgramInput } from "@/lib/programValidation";

/**
 * Creating and editing a program, from the sheet on the list. Both end on the
 * list with the sheet closed, which is what the redirect is for: the URL is
 * what opened the panel, so the URL is what has to close it.
 */

/** The tier rows, paired in the order the form lists them. */
function tierRows(formData: FormData): { minCustomers: string; value: string }[] {
  const customers = formData.getAll("tierCustomers").map(String);
  const values = formData.getAll("tierValue").map(String);
  return customers.map((minCustomers, i) => ({ minCustomers, value: values[i] ?? "" }));
}

function read(formData: FormData) {
  const result = validateProgramInput({
    name: String(formData.get("name") ?? ""),
    defaultCommissionRate: String(formData.get("defaultCommissionRate") ?? ""),
    commissionDurationType: String(formData.get("commissionDurationType") ?? ""),
    commissionDurationMonths: String(formData.get("commissionDurationMonths") ?? ""),
    attributionWindowDays: String(formData.get("attributionWindowDays") ?? ""),
    holdingPeriodDays: String(formData.get("holdingPeriodDays") ?? ""),
    minimumPayout: String(formData.get("minimumPayout") ?? ""),
    // A form without the reward fields keeps the stored reward and tiers.
    ...(formData.has("commissionType") && {
      commissionType: String(formData.get("commissionType")),
      fixedAmount: String(formData.get("fixedAmount") ?? ""),
      fixedCurrency: String(formData.get("fixedCurrency") ?? ""),
      tiers: tierRows(formData),
    }),
  });
  if (result.error !== null) return result;
  return { error: null, parsed: { ...result.parsed, signupOpen: formData.get("signupOpen") === "on" } };
}

/**
 * The discount picked on the form, and whether links apply it, or nothing to
 * change when the form had no discount field (Stripe not connected, or its
 * coupons could not be listed). No discount turns it off.
 */
async function discount(ownerId: string, productId: string, programId: string | null, formData: FormData) {
  if (!formData.has("discountRef")) return { error: null };
  const picked = String(formData.get("discountRef"));
  const result = await programDiscount(ownerId, productId, programId, picked === NO_DISCOUNT ? "" : picked);
  if (result.error !== null) return result;
  const linkDiscount = result.discountRef !== null && formData.get("linkDiscount") === "on";
  return { ...result, linkDiscount };
}

export async function createProgramAction(
  product: { id: string; slug: string },
  _prev: { error: string },
  formData: FormData
): Promise<{ error: string }> {
  const ownerId = await requireOwner();
  const result = read(formData);
  if (result.error !== null) return { error: result.error };
  const { error, ...coupon } = await discount(ownerId, product.id, null, formData);
  if (error !== null) return { error };
  await createProgram(ownerId, product.id, { ...result.parsed, ...coupon });
  // The sidebar counts programs and is rendered by the dashboard layout, which
  // a soft navigation reuses from cache.
  revalidatePath("/dashboard", "layout");
  redirect(`/dashboard/products/${product.slug}/programs`);
}

export async function updateProgramAction(
  product: { id: string; slug: string },
  programId: string,
  _prev: { error: string },
  formData: FormData
): Promise<{ error: string }> {
  const ownerId = await requireOwner();
  const result = read(formData);
  if (result.error !== null) return { error: result.error };
  const { error, ...coupon } = await discount(ownerId, product.id, programId, formData);
  if (error !== null) return { error };
  await updateProgram(ownerId, product.id, programId, { ...result.parsed, ...coupon });
  revalidatePath("/dashboard", "layout");
  redirect(`/dashboard/products/${product.slug}/programs`);
}
