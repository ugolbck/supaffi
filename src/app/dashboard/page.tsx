import { redirect } from "next/navigation";
import { requireOwner } from "@/app/requireOwner";
import { listMerchantsForOwner } from "@/lib/merchant";

/**
 * Home is a product. The product switcher lists every product, so a page
 * that lists them again would only be a second way to the same place. The
 * first live product wins; with none live, the first one, whose page takes
 * the Owner back into its setup.
 *
 * The layout redirects an Owner with no products into onboarding before this
 * ever renders.
 */
export default async function DashboardHome() {
  // The layout checks the session too. Kept here because every page under
  // /dashboard carries its own check and none of them lean on the layout.
  const ownerId = await requireOwner();
  const merchants = await listMerchantsForOwner(ownerId);
  const home = merchants.find((m) => m.onboardingCompletedAt !== null) ?? merchants[0];
  redirect(home ? `/dashboard/products/${home.slug}` : "/onboarding");
}
