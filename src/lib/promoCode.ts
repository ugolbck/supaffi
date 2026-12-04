import { Prisma } from "@prisma/client";
import type { PaymentProvider } from "@prisma/client";
import { db } from "@/lib/db";
import type { CurrencyTotal } from "@/lib/analytics";
import { isUniqueConstraintError } from "@/lib/prismaErrors";
import { suggestedCodes } from "@/lib/coupon";
import { paymentProviderFor } from "@/lib/payments";
import type { PromoCodeAdapter, PromoMerchant } from "@/lib/payments/types";

/**
 * Promo codes that credit an Affiliate, on whichever payment provider the
 * product uses (its adapter's `promoCodes`).
 *
 * Most are issued: Supaffi creates the code in the provider from the discount
 * on the Affiliate's program, under a name the Affiliate (or the Owner) picks.
 * The Owner can also link a code that already exists in the provider, for a
 * deal made outside the program. Either way the provider's id for the code is
 * stored, and every sale is matched on it.
 */

export const MAX_PROMO_CODES_PER_AFFILIATE = 20;
// Far longer than any code a provider would hold; only stops an absurd paste
// from reaching the provider.
const MAX_CODE_LENGTH = 200;

export type PromoCodeRow = { id: string; code: string; discountLabel: string | null };

/** `keyLacksPermission` sends the Owner to replace the key, from the form. */
export type PromoCodeResult = { ok: true } | { ok: false; error: string; keyLacksPermission?: true };

const ACTIVE = { disabledAt: null } as const;

type MerchantForCodes = PromoMerchant & { paymentProvider: PaymentProvider };

/** The product's promo code adapter, or why it has none to use. */
function codesFor(merchant: MerchantForCodes): { codes: PromoCodeAdapter } | PromoCodeResult {
  const provider = paymentProviderFor(merchant);
  if (!provider.promoCodes) return { ok: false, error: `${provider.name} has no promo codes` };
  if (!merchant.paymentKeyEnc) return { ok: false, error: `Connect ${provider.name} first` };
  return { codes: provider.promoCodes };
}

const MERCHANT_FOR_CODES = { paymentProvider: true, paymentKeyEnc: true, paymentSandbox: true } as const;

async function ownedAffiliate(ownerId: string, merchantId: string, affiliateId: string) {
  return db.affiliate.findFirst({
    where: { id: affiliateId, merchantId, merchant: { ownerId } },
    select: { id: true, merchant: { select: { id: true, ...MERCHANT_FOR_CODES } } },
  });
}

export async function addPromoCode(
  ownerId: string,
  merchantId: string,
  affiliateId: string,
  rawCode: string
): Promise<PromoCodeResult> {
  const code = rawCode.trim();
  if (code === "") return { ok: false, error: "Enter a code" };
  if (code.length > MAX_CODE_LENGTH) return { ok: false, error: "That code is too long" };

  const affiliate = await ownedAffiliate(ownerId, merchantId, affiliateId);
  if (!affiliate) return { ok: false, error: "Affiliate not found" };
  const ready = codesFor(affiliate.merchant);
  if (!("codes" in ready)) return ready;

  const count = await db.affiliatePromoCode.count({ where: { affiliateId, ...ACTIVE } });
  if (count >= MAX_PROMO_CODES_PER_AFFILIATE) {
    return { ok: false, error: `An affiliate can have up to ${MAX_PROMO_CODES_PER_AFFILIATE} codes` };
  }

  const found = await ready.codes.findCode(affiliate.merchant, code);
  if (!found.ok) return found;

  try {
    await db.affiliatePromoCode.create({
      data: {
        merchantId,
        affiliateId,
        promoCodeRef: found.ref,
        code: found.code,
      },
    });
  } catch (err) {
    if (!isUniqueConstraintError(err)) throw err;
    return { ok: false, error: "That code already belongs to an affiliate" };
  }
  return { ok: true };
}

// What the customer types: letters and digits only, which every provider
// takes, and short, because a creator reads it out in a video.
const CODE_PATTERN = /^[A-Z0-9]{3,20}$/;

/**
 * Creates a code in the provider from the program's discount, under the name
 * given, and gives it to the Affiliate. One live issued code per Affiliate: a
 * second is refused until the first is turned off.
 */
async function issue(affiliateId: string, rawCode: string): Promise<PromoCodeResult> {
  const code = rawCode.trim().toUpperCase();
  if (!CODE_PATTERN.test(code)) return { ok: false, error: "Use 3 to 20 letters or numbers" };

  const affiliate = await db.affiliate.findUnique({
    where: { id: affiliateId },
    select: {
      merchantId: true,
      merchant: { select: { ownerId: true, ...MERCHANT_FOR_CODES } },
      program: { select: { discountRef: true, discountLabel: true } },
      promoCodes: { where: { issued: true, ...ACTIVE }, select: { id: true } },
      _count: { select: { promoCodes: { where: { issued: true } } } },
    },
  });
  if (!affiliate) return { ok: false, error: "Affiliate not found" };
  const { discountRef, discountLabel } = affiliate.program;
  if (!discountRef) return { ok: false, error: "This program has no discount" };
  if (affiliate.promoCodes.length > 0) return { ok: false, error: "There is already a code" };
  const ready = codesFor(affiliate.merchant);
  if (!("codes" in ready)) return ready;
  // A turned off code is inactive in the provider, which would let its text
  // be used again. Refused here, so a code that leaked stays dead.
  if ((await usedBefore(affiliate.merchant.ownerId, [code])).length > 0) return { ok: false, error: "That code is taken" };

  const created = await ready.codes.createCode(affiliate.merchant, {
    discountRef,
    code,
    affiliateId,
    attempt: affiliate._count.promoCodes,
  });
  if (!created.ok) return created;

  try {
    await db.affiliatePromoCode.create({
      data: {
        merchantId: affiliate.merchantId,
        affiliateId,
        promoCodeRef: created.ref,
        code: created.code,
        issued: true,
        discountLabel,
      },
    });
  } catch (err) {
    // Two claims at once get the same code back from the provider (the
    // idempotency key on Stripe, the adopted copy on Polar); the first stored it.
    if (!isUniqueConstraintError(err)) throw err;
  }
  return { ok: true };
}

/** The Affiliate claiming their own code, from their dashboard. */
export async function claimPromoCode(affiliateId: string, code: string): Promise<PromoCodeResult> {
  return issue(affiliateId, code);
}

/** The Owner making the code for an Affiliate, from the affiliate panel. */
export async function issuePromoCode(
  ownerId: string,
  merchantId: string,
  affiliateId: string,
  code: string
): Promise<PromoCodeResult> {
  if (!(await ownedAffiliate(ownerId, merchantId, affiliateId))) return { ok: false, error: "Affiliate not found" };
  return issue(affiliateId, code);
}

/**
 * Stops a code crediting anyone. An issued code is deactivated in the
 * provider too, so customers can no longer use it; a linked one is the
 * Owner's own and is left as it is. The subscriptions a code already brought keep
 * earning, because they belong to the click that sale recorded, not to the
 * code. Kept, not deleted, so its sales stay counted on it.
 */
export async function turnOffPromoCode(
  ownerId: string,
  merchantId: string,
  affiliateId: string,
  promoCodeId: string
): Promise<PromoCodeResult> {
  const affiliate = await ownedAffiliate(ownerId, merchantId, affiliateId);
  if (!affiliate) return { ok: false, error: "Affiliate not found" };
  const code = await db.affiliatePromoCode.findFirst({
    where: { id: promoCodeId, affiliateId, merchantId, ...ACTIVE },
    select: { id: true, issued: true, promoCodeRef: true },
  });
  if (!code) return { ok: true };

  if (code.issued) {
    const ready = codesFor(affiliate.merchant);
    if (!("codes" in ready)) return ready;
    const off = await ready.codes.deactivateCode(affiliate.merchant, code.promoCodeRef);
    if (!off.ok) return off;
  }
  await db.affiliatePromoCode.update({ where: { id: code.id }, data: { disabledAt: new Date() } });
  return { ok: true };
}

/** The codes that credit this Affiliate now, oldest first. */
export async function listPromoCodes(affiliateId: string): Promise<PromoCodeRow[]> {
  return db.affiliatePromoCode.findMany({
    where: { affiliateId, ...ACTIVE },
    select: { id: true, code: true, discountLabel: true },
    orderBy: { createdAt: "asc" },
  });
}

/**
 * What the Affiliate's dashboard shows next to their link: their live code,
 * or, when they have none and their program has a discount, the claim form
 * with a name already filled in. Neither when there is nothing to offer.
 */
/** `throughLinks` is set when the program fills the code in for visitors from the affiliate's link, with or without the banner. */
export type PromoCodeOffer =
  | { kind: "code"; code: string; discountLabel: string | null; throughLinks: "links" | "banner" | null }
  | { kind: "claim"; suggested: string; discountLabel: string; throughLinks: "links" | "banner" | null }
  | null;

export async function promoCodeOffer(affiliateId: string): Promise<PromoCodeOffer> {
  const affiliate = await db.affiliate.findUnique({
    where: { id: affiliateId },
    select: {
      merchant: { select: { ownerId: true } },
      program: { select: { discountRef: true, discountLabel: true, linkDiscount: true, discountBanner: true } },
      links: { where: { isPrimary: true }, select: { code: true }, take: 1 },
      // An issued code first: it is the one made for this program.
      promoCodes: { where: ACTIVE, select: { code: true, discountLabel: true }, orderBy: [{ issued: "desc" }, { createdAt: "asc" }], take: 1 },
    },
  });
  if (!affiliate) return null;
  const { discountRef, discountLabel, linkDiscount, discountBanner } = affiliate.program;
  const throughLinks = discountRef && linkDiscount ? (discountBanner ? "banner" : "links") : null;
  const live = affiliate.promoCodes[0];
  if (live) return { kind: "code", code: live.code, discountLabel: live.discountLabel, throughLinks };
  if (!discountRef || !discountLabel) return null;
  const suggested = (await freeCodes(affiliate.merchant.ownerId, affiliate.links[0]?.code ?? "", discountLabel))[0] ?? "";
  return { kind: "claim", suggested, discountLabel, throughLinks };
}

/** The suggested codes no product of this Owner has used, best first. */
async function freeCodes(ownerId: string, linkCode: string, discountLabel: string | null): Promise<string[]> {
  const candidates = suggestedCodes(linkCode, discountLabel).filter((c) => CODE_PATTERN.test(c));
  const used = new Set((await usedBefore(ownerId, candidates)).map((c) => c.toUpperCase()));
  return candidates.filter((c) => !used.has(c));
}

/**
 * What a visitor from an Affiliate's link gets at checkout, when their
 * program applies its discount through links: the Affiliate's code, and the
 * Affiliate's first name for the banner. `ref` is the provider's id for the
 * code, which a checkout the Merchant builds in code passes instead of the text.
 */
export type LinkDiscount = {
  code: string;
  ref: string;
  label: string;
  name: string | null;
  banner: boolean;
  /** Stripe codes Supaffi makes are for a customer's first purchase only; Polar's are once per customer. */
  newCustomersOnly: boolean;
};

// A code that could not be made is not asked for again on every click: the
// provider would be called by every visitor while the key lacks a permission.
const RETRY_AFTER_MS = 10 * 60 * 1000;
const MAX_TRACKED_FAILURES = 10_000;
// Candidates tried on one click before giving up until the next.
const MAX_CANDIDATES = 3;

const globalForLinkCodes = globalThis as unknown as {
  supaffiLinkCodeFailures?: Map<string, number>;
  supaffiLinkCodeInFlight?: Map<string, Promise<void>>;
};
const failures = globalForLinkCodes.supaffiLinkCodeFailures ?? new Map<string, number>();
const inFlight = globalForLinkCodes.supaffiLinkCodeInFlight ?? new Map<string, Promise<void>>();
if (process.env.NODE_ENV !== "production") {
  globalForLinkCodes.supaffiLinkCodeFailures = failures;
  globalForLinkCodes.supaffiLinkCodeInFlight = inFlight;
}

/** How long a click waits for its code to be made before answering without it. */
export const LINK_DISCOUNT_WAIT_MS = 2000;

/**
 * linkDiscountFor for a visitor waiting on it. Undefined when it could not be
 * told in time (after LINK_DISCOUNT_WAIT_MS, or on any error), which is not
 * the same as null, no discount: a caller keeps what it held rather than
 * dropping it. A code still being made carries on and is there next time.
 */
export async function linkDiscountWithin(
  affiliateId: string,
  waitMs: number = LINK_DISCOUNT_WAIT_MS
): Promise<LinkDiscount | null | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs);
  });
  const lookup = linkDiscountFor(affiliateId).catch((err) => {
    logLinkDiscountError(affiliateId, err);
    return undefined;
  });
  try {
    return await Promise.race([lookup, late]);
  } finally {
    clearTimeout(timer);
  }
}

export function logLinkDiscountError(affiliateId: string, err: unknown): void {
  console.error(`[track] could not get the link discount for affiliate ${affiliateId}: ${err instanceof Error ? err.message : String(err)}`);
}

/** For tests: forgets every failed attempt. */
export function resetLinkCodeFailures(): void {
  failures.clear();
}

/**
 * The discount a click on this Affiliate's link carries, or null when their
 * program does not apply one through links. An Affiliate who never had an
 * issued code gets one made under the first free suggested name, once, even
 * when several visitors arrive at the same moment.
 */
export async function linkDiscountFor(affiliateId: string, now: number = Date.now()): Promise<LinkDiscount | null> {
  return (await resolveLinkDiscount(affiliateId, now, true)) as LinkDiscount | null;
}

/**
 * The same, from the database alone: "pending" when the Affiliate's code
 * still has to be made, which the caller has made after answering.
 */
export async function linkDiscountNow(affiliateId: string, now: number = Date.now()): Promise<LinkDiscount | null | "pending"> {
  return resolveLinkDiscount(affiliateId, now, false);
}

async function resolveLinkDiscount(affiliateId: string, now: number, make: boolean): Promise<LinkDiscount | null | "pending"> {
  const affiliate = await db.affiliate.findUnique({
    where: { id: affiliateId },
    select: {
      name: true,
      merchant: { select: { ownerId: true, paymentProvider: true, paymentKeyEnc: true } },
      program: { select: { linkDiscount: true, discountBanner: true, discountRef: true, discountLabel: true } },
      links: { where: { isPrimary: true }, select: { code: true }, take: 1 },
    },
  });
  if (!affiliate) return null;
  const { linkDiscount, discountBanner, discountRef, discountLabel } = affiliate.program;
  if (!linkDiscount || !discountRef) return null;

  let code = await liveIssuedCode(affiliateId);
  if (!code) {
    // A code the Owner turned off stays off: no new one is made in its place.
    // The Owner issues another from the affiliate's panel if they want one.
    if (await db.affiliatePromoCode.count({ where: { affiliateId, issued: true } })) return null;
    // No key to make one with.
    if (!affiliate.merchant.paymentKeyEnc) return null;
    const failedAt = failures.get(affiliateId);
    if (failedAt !== undefined && now - failedAt < RETRY_AFTER_MS) return null;
    if (!make) return "pending";
    let making = inFlight.get(affiliateId);
    if (!making) {
      making = makeCode(affiliateId, affiliate.merchant.ownerId, affiliate.links[0]?.code ?? "", discountLabel, now).finally(() =>
        inFlight.delete(affiliateId)
      );
      inFlight.set(affiliateId, making);
    }
    await making;
    code = await liveIssuedCode(affiliateId);
    if (!code) return null;
  }

  const label = code.discountLabel ?? discountLabel;
  if (!label) return null;
  // The name is for the banner only, so it is not handed out without one.
  return {
    code: code.code,
    ref: code.promoCodeRef,
    label,
    name: discountBanner ? firstName(affiliate.name) : null,
    banner: discountBanner,
    newCustomersOnly: affiliate.merchant.paymentProvider === "STRIPE",
  };
}

function liveIssuedCode(affiliateId: string) {
  return db.affiliatePromoCode.findFirst({
    where: { affiliateId, issued: true, ...ACTIVE },
    select: { code: true, promoCodeRef: true, discountLabel: true },
    orderBy: { createdAt: "asc" },
  });
}

async function makeCode(affiliateId: string, ownerId: string, linkCode: string, discountLabel: string | null, now: number) {
  for (const candidate of (await freeCodes(ownerId, linkCode, discountLabel)).slice(0, MAX_CANDIDATES)) {
    const made = await issue(affiliateId, candidate);
    if (made.ok || made.error === "There is already a code") {
      failures.delete(affiliateId);
      return;
    }
    if (made.error !== "That code is taken") break;
    // Taken by this affiliate's own code, made at the same moment elsewhere
    // (a claim, or a click another process answered): that one stands.
    if (await liveIssuedCode(affiliateId)) {
      failures.delete(affiliateId);
      return;
    }
    // Otherwise by a code Supaffi never saw: the next name.
  }
  failures.delete(affiliateId);
  failures.set(affiliateId, now);
  while (failures.size > MAX_TRACKED_FAILURES) {
    const oldest = failures.keys().next();
    if (oldest.done) break;
    failures.delete(oldest.value);
  }
}

/**
 * The first word of the Affiliate's name, as the banner greets with it, when
 * it reads as a name. Anyone can sign up with any name, and this one is shown
 * on the Merchant's site, so anything but letters (an apostrophe or a hyphen
 * inside) is left out and the banner greets no one.
 */
function firstName(name: string | null): string | null {
  const first = name?.trim().split(/\s+/)[0] ?? "";
  return /^\p{L}(?:[\p{L}\p{M}'’-]{0,18}\p{L})?$/u.test(first) ? first : null;
}

/**
 * The texts among `codes` any of this Owner's products has had a code under,
 * live or off. Across products, because products can share a payment account.
 */
async function usedBefore(ownerId: string, codes: string[]): Promise<string[]> {
  if (codes.length === 0) return [];
  const rows = await db.affiliatePromoCode.findMany({
    where: { merchant: { ownerId }, OR: codes.map((code) => ({ code: { equals: code, mode: "insensitive" as const } })) },
    select: { code: true },
  });
  return rows.map((r) => r.code);
}

export type PromoCodeStats = PromoCodeRow & { issued: boolean; off: boolean; conversions: number; earned: CurrencyTotal[] };

/**
 * Every code with what it has brought in, counted the way a link's sales are
 * (listLinksWithStats): a voided sale is not counted or earned, an unpaid
 * adjustment row counts nowhere, a paid one stays in.
 */
export async function listPromoCodesWithStats(affiliateId: string): Promise<PromoCodeStats[]> {
  // Turned off ones too, after the live ones: what they earned is still theirs.
  const codes = (
    await db.affiliatePromoCode.findMany({
      where: { affiliateId },
      select: { id: true, code: true, discountLabel: true, issued: true, disabledAt: true },
      orderBy: [{ disabledAt: { sort: "desc", nulls: "first" } }, { createdAt: "asc" }],
    })
  ).map(({ disabledAt, ...code }) => ({ ...code, off: disabledAt !== null }));
  if (codes.length === 0) return [];

  const rows = await db.commission.findMany({
    where: {
      affiliateId,
      click: { promoCodeId: { in: codes.map((c) => c.id) } },
      status: { not: "VOIDED" },
      OR: [{ status: "PAID" }, { adjustsCommissionId: null }],
    },
    select: { amount: true, currency: true, click: { select: { promoCodeId: true } } },
  });

  const totals = new Map<string, Map<string, Prisma.Decimal>>();
  const conversions = new Map<string, number>();
  for (const row of rows) {
    const codeId = row.click.promoCodeId;
    if (!codeId) continue;
    conversions.set(codeId, (conversions.get(codeId) ?? 0) + 1);
    const byCurrency = totals.get(codeId) ?? new Map<string, Prisma.Decimal>();
    byCurrency.set(row.currency, (byCurrency.get(row.currency) ?? new Prisma.Decimal(0)).add(row.amount));
    totals.set(codeId, byCurrency);
  }

  return codes.map((code) => ({
    ...code,
    conversions: conversions.get(code.id) ?? 0,
    earned: [...(totals.get(code.id) ?? new Map<string, Prisma.Decimal>())]
      .map(([currency, total]) => ({ currency, total: total.toFixed(2) }))
      .sort((a, b) => a.currency.localeCompare(b.currency)),
  }));
}
