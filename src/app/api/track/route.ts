import { NextRequest, NextResponse, after } from "next/server";
import { randomUUID } from "crypto";
import { db } from "@/lib/db";
import { ext } from "@/extensions";
import { servedDomain } from "@/lib/domainOwnership";
import { REFERRAL_QUERY_PARAM } from "@/lib/referral";
import { clientAddress, isPrivateAddress } from "@/lib/clientAddress";
import { isClickLimited, rememberClick } from "@/lib/trackThrottle";
import { linkDiscountFor, linkDiscountNow, logLinkDiscountError } from "@/lib/promoCode";

const CORS = { "Access-Control-Allow-Origin": "*" };

/** How long a browser's own token counts as the same visit. */
const RELOAD_WINDOW_MS = 10 * 60 * 1000;

// Called cross-origin, from the Merchant's own site (wherever the tracking
// script is embedded), not from this Merchant's own domain — so this is
// the one endpoint that deliberately allows any origin. No sensitive data
// goes in or out, and it carries no financial risk by itself (see
// CONTEXT.md); only a signature-verified Stripe webhook event ever creates
// a Commission.
//
// Returns a Referral Token. The script is responsible for storing it as a
// first-party cookie on the Merchant's own domain (document.cookie, set
// client-side — a Set-Cookie header from this response would be scoped to
// Supaffi's domain, not the Merchant's, and would be useless here) so the
// Merchant's own checkout code can read it later and pass it into Stripe.
export async function GET(req: NextRequest) {
  const host = req.headers.get("host");
  // Lowercased: every code here is, and links shared from a tool a product
  // moved from can carry the code in any case.
  const referralCode = req.nextUrl.searchParams.get(REFERRAL_QUERY_PARAM)?.trim().toLowerCase();
  if (!host || !referralCode) {
    return new NextResponse(null, { status: 400 });
  }

  const merchant = await db.merchant.findFirst({
    where: servedDomain(host),
    select: { id: true, ownerId: true },
  });
  // A product owners.serves turns away answers like an unknown one.
  if (!merchant || !(await ext.owners.serves(merchant.ownerId))) {
    return new NextResponse(null, { status: 404 });
  }

  // Only live codes attribute. A code its Affiliate renamed or deleted
  // (RetiredLinkCode) is not looked up here: the edit dialog tells the
  // Affiliate that old links stop earning, and quietly crediting them anyway
  // would contradict what they were told. Retiring it still keeps the code
  // from ever resolving for someone else.
  const link = await db.affiliateLink.findUnique({
    where: { code: referralCode },
    select: {
      id: true,
      affiliate: {
        select: {
          id: true,
          merchantId: true,
          status: true,
          program: { select: { id: true, attributionWindowDays: true } },
        },
      },
    },
  });
  // The code is globally unique, so a code belonging to another Merchant
  // resolves but must not attribute here. An affiliate waiting for approval,
  // or declined, has a link that records nothing.
  if (!link || link.affiliate.merchantId !== merchant.id || link.affiliate.status !== "ACTIVE") {
    return new NextResponse(null, { status: 404 });
  }

  // A reload sends back the token this browser was just given, and keeps that
  // Click rather than writing another. Only the browser's own token is trusted
  // for this, never the address, which many customers can share. A later visit
  // is a new click: it restarts the attribution window and, after a purchase,
  // starts a new referral, the same as it always has.
  const heldToken = req.nextUrl.searchParams.get("token");
  if (heldToken) {
    const held = await db.click.findUnique({
      where: { referralToken: heldToken },
      select: { linkId: true, createdAt: true, fraudConfirmedAt: true },
    });
    if (
      held &&
      held.linkId === link.id &&
      held.fraudConfirmedAt === null &&
      Date.now() - held.createdAt.getTime() < RELOAD_WINDOW_MS
    ) {
      return answer(heldToken, link.affiliate.id);
    }
  }

  // Limited only when the address is an internet visitor. A private one means
  // the proxy in front did not report the visitor (an operator's own proxy
  // with no X-Forwarded-For), and every visitor would then share one key and
  // be throttled together.
  const address = clientAddress(req.headers);
  const throttled = address !== null && !isPrivateAddress(address) ? address : null;
  if (throttled && isClickLimited(throttled)) {
    return new NextResponse(null, { status: 429, headers: CORS });
  }

  const referralToken = randomUUID();
  const expiresAt = new Date(
    Date.now() + link.affiliate.program.attributionWindowDays * 24 * 60 * 60 * 1000
  );

  if (throttled) rememberClick(throttled);
  await db.click.create({
    data: {
      affiliateId: link.affiliate.id,
      programId: link.affiliate.program.id,
      linkId: link.id,
      referralToken,
      expiresAt,
    },
  });

  return answer(referralToken, link.affiliate.id);
}

/**
 * The token, and the discount the Affiliate's program applies through their
 * link, if any, read from the database only: the visitor's links are tagged
 * with the token as soon as it arrives, and a click must never wait on the
 * payment provider. An Affiliate whose code still has to be made gets it made
 * after the answer, and the script asks for it a moment later
 * (`discountPending`). A lookup that fails leaves the click as it is: tracked,
 * with no discount.
 */
async function answer(referralToken: string, affiliateId: string) {
  const discount = await linkDiscountNow(affiliateId).catch((err) => {
    logLinkDiscountError(affiliateId, err);
    return null;
  });
  if (discount === "pending") {
    after(() => linkDiscountFor(affiliateId).catch((err) => logLinkDiscountError(affiliateId, err)));
    return NextResponse.json({ referralToken, discountPending: true }, { headers: CORS });
  }
  return NextResponse.json(discount ? { referralToken, discount } : { referralToken }, { headers: CORS });
}
