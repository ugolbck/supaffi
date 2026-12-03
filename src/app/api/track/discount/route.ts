import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { ext } from "@/extensions";
import { servedDomain } from "@/lib/domainOwnership";
import { linkDiscountWithin } from "@/lib/promoCode";

const CORS = { "Access-Control-Allow-Origin": "*" };
const NONE = () => NextResponse.json({}, { headers: CORS });

// The discount a held referral still carries, asked by the tracking script on
// a later page before it shows the one it kept in its cookie. The program may
// have stopped applying it through links, the code may have been turned off,
// or the click may have run out of its attribution window since, and the
// cookie would not know. Called cross-origin like /api/track, and only by a
// browser holding a discount, so most visitors never call it.
//
// Answers {} for anything that does not carry one, without saying why: a
// token is the visitor's own, and this says nothing to anyone else.
export async function GET(req: NextRequest) {
  const host = req.headers.get("host");
  const token = req.nextUrl.searchParams.get("token");
  if (!host || !token) return new NextResponse(null, { status: 400 });

  const merchant = await db.merchant.findFirst({ where: servedDomain(host), select: { id: true, ownerId: true } });
  if (!merchant || !(await ext.owners.serves(merchant.ownerId))) return new NextResponse(null, { status: 404 });

  // A visitor's own click on this Merchant, still in its window, never one
  // confirmed as fraud, and never the stand-in for a promo code sale.
  const click = await db.click.findFirst({
    where: {
      referralToken: token,
      affiliate: { merchantId: merchant.id },
      promoCheckoutRef: null,
      fraudConfirmedAt: null,
      expiresAt: { gt: new Date() },
    },
    select: { affiliateId: true },
  });
  if (!click) return NONE();

  const discount = await linkDiscountWithin(click.affiliateId);
  return discount ? NextResponse.json({ discount }, { headers: CORS }) : NONE();
}
