import type { Affiliate } from "@prisma/client";
import { db } from "@/lib/db";
import { isDisposableEmail } from "@/lib/disposableDomains";

/**
 * Why a sale should wait for the Owner even though it is not a self referral,
 * or null. Read from what the sale event and the database already hold: no
 * paid service, nothing fetched.
 *
 * - The buyer's email is another affiliate of this product. Two affiliates
 *   buying through each other's links earn on their own money.
 * - The buyer's email is at a throwaway inbox service, which a paying customer
 *   has no reason to use.
 *
 * Only a referral's first sale is checked. A renewal carries the same buyer,
 * and asking the Owner again every month about a sale they already let
 * through would bury the flags that matter. The self referral checks keep
 * running on every renewal, as before.
 */
export async function heldSaleReason(
  merchantId: string,
  affiliate: Affiliate,
  clickId: string,
  buyerEmail: string | null | undefined
): Promise<string | null> {
  const email = buyerEmail?.trim().toLowerCase();
  if (!email) return null;
  if ((await db.commission.count({ where: { clickId } })) > 0) return null;

  const other = await db.affiliate.findFirst({
    where: { merchantId, email, id: { not: affiliate.id } },
    select: { id: true },
  });
  if (other) return `affiliate:${email}`;
  if (isDisposableEmail(email)) return `disposable:${email}`;
  return null;
}
