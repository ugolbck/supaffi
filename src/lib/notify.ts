import { randomUUID } from "crypto";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { isSingleAddress, productMail, type OutgoingEmail } from "@/lib/mail";
import {
  applicationEmail,
  declinedEmail,
  earnedEmail,
  flaggedSaleEmail,
  newAffiliateEmail,
  newSaleEmail,
  paidEmail,
  inviteEmail,
  passwordLinkEmail,
  programInviteEmail,
  welcomeEmail,
} from "@/lib/emails";
import { formatDate, formatMoney, termsLine } from "@/lib/format";
import { linkUrl } from "@/lib/affiliateLink";
import { dashboardOrigin } from "@/lib/instance";
import { originFor } from "@/lib/url";
import { issueResetToken, LINK_TTL_MS } from "@/lib/affiliatePassword";
import { flagReasonText } from "@/lib/commissionReason";

/**
 * Queues the emails an event calls for, inside the transaction that records
 * the event. Nothing is queued while the product has email off, so a product
 * without it behaves exactly as before.
 *
 * Each email has a key unique per product, so an event processed twice (a
 * redelivered webhook, a retried action) queues it once.
 */

type Tx = Prisma.TransactionClient;

async function queue(tx: Tx, merchantId: string, emails: { key: string; email: OutgoingEmail }[]): Promise<void> {
  // One plain address per email. Signup accepts loose addresses, and a comma
  // list would otherwise have the product's server copy the email to strangers.
  const sendable = emails.filter(({ email }) => isSingleAddress(email.to));
  if (sendable.length === 0) return;
  await tx.email.createMany({
    data: sendable.map(({ key, email }) => ({ merchantId, dedupeKey: key, ...email })),
    skipDuplicates: true,
  });
}

function ownerLink(path: string): string | null {
  const origin = dashboardOrigin();
  return origin ? `${origin}${path}` : null;
}

/**
 * An invitation the Owner sends to join a program (src/lib/programInvite.ts).
 * Sent whatever the affiliate email switch says: the Owner asked for this one
 * email. Answers false while the product has email off, and nothing is sent.
 */
export async function emailProgramInvite(merchantId: string, programId: string, to: string, href: string): Promise<boolean> {
  const mail = await productMail(merchantId);
  const program = await db.program.findFirst({
    where: { id: programId, merchantId },
    select: {
      defaultCommissionRate: true,
      commissionDurationType: true,
      commissionDurationMonths: true,
      attributionWindowDays: true,
      holdingPeriodDays: true,
      discountRef: true,
      discountLabel: true,
      merchant: { select: { name: true, websiteUrl: true } },
    },
  });
  if (!mail || !program || !isSingleAddress(to)) return false;
  const earning = termsLine({
    rate: Number(program.defaultCommissionRate),
    durationType: program.commissionDurationType,
    durationMonths: program.commissionDurationMonths,
    attributionWindowDays: program.attributionWindowDays,
    holdingPeriodDays: program.holdingPeriodDays,
  }).split(" · ")[0];
  await queue(db, merchantId, [
    {
      // Each invite is its own email: inviting someone again sends again.
      key: `program-invite:${randomUUID()}`,
      email: programInviteEmail({
        to,
        product: program.merchant.name,
        site: program.merchant.websiteUrl,
        earning,
        attributionWindowDays: program.attributionWindowDays,
        holdingPeriodDays: program.holdingPeriodDays,
        discount: program.discountRef ? program.discountLabel : null,
        href,
      }),
    },
  ]);
  return true;
}

const JOINED_SELECT = {
  id: true,
  email: true,
  name: true,
  status: true,
  customCommissionRate: true,
  links: { where: { isPrimary: true }, select: { code: true, destinationPath: true }, take: 1 },
  program: {
    select: {
      name: true,
      defaultCommissionRate: true,
      commissionDurationType: true,
      commissionDurationMonths: true,
      attributionWindowDays: true,
      holdingPeriodDays: true,
      discountRef: true,
      discountLabel: true,
    },
  },
  merchant: { select: { id: true, name: true, slug: true, domain: true, websiteUrl: true } },
} satisfies Prisma.AffiliateSelect;

type JoinedAffiliate = Prisma.AffiliateGetPayload<{ select: typeof JOINED_SELECT }>;

/** The Affiliate's link and terms, sent once they can earn. */
function welcomeFor(affiliate: JoinedAffiliate): { key: string; email: OutgoingEmail } | null {
  const { merchant, program } = affiliate;
  const link = affiliate.links[0];
  // A product whose domain was taken over has no affiliate pages to link to.
  if (!link || !merchant.domain) return null;
  const terms = termsLine({
    rate: Number(affiliate.customCommissionRate ?? program.defaultCommissionRate),
    durationType: program.commissionDurationType,
    durationMonths: program.commissionDurationMonths,
    attributionWindowDays: program.attributionWindowDays,
    holdingPeriodDays: program.holdingPeriodDays,
  }).split(" · ")[0];
  return {
    key: `welcome:${affiliate.id}`,
    email: welcomeEmail({
      to: affiliate.email,
      product: merchant.name,
      link: linkUrl(merchant.websiteUrl, link),
      terms,
      discount: program.discountRef ? program.discountLabel : null,
      href: `${originFor(merchant.domain)}/affiliates/dashboard`,
    }),
  };
}

/**
 * A new Affiliate: the Owner hears who, and the Affiliate gets their link. An
 * application waiting for approval goes to the Owner alone, whatever the new
 * affiliates switch says, since it needs their answer; the Affiliate hears
 * once it is given (`notifyAffiliateDecided`).
 */
export async function notifyAffiliateJoined(tx: Tx, affiliateId: string): Promise<void> {
  const affiliate = await tx.affiliate.findUnique({ where: { id: affiliateId }, select: JOINED_SELECT });
  if (!affiliate) return;
  const { merchant, program } = affiliate;
  const mail = await productMail(merchant.id, tx);
  if (!mail) return;

  if (affiliate.status === "PENDING") {
    await queue(tx, merchant.id, [
      {
        key: `applied:${affiliate.id}`,
        email: applicationEmail({
          to: mail.ownerEmail,
          product: merchant.name,
          affiliate,
          program: program.name,
          href: ownerLink(`/dashboard/products/${merchant.slug}/affiliates?affiliate=${affiliate.id}`),
        }),
      },
    ]);
    return;
  }

  const emails: { key: string; email: OutgoingEmail }[] = [];
  if (mail.notifyNewAffiliates) {
    emails.push({
      key: `joined:${affiliate.id}`,
      email: newAffiliateEmail({
        to: mail.ownerEmail,
        product: merchant.name,
        affiliate,
        program: program.name,
        href: ownerLink(`/dashboard/products/${merchant.slug}/affiliates?affiliate=${affiliate.id}`),
      }),
    });
  }
  const welcome = mail.emailAffiliates ? welcomeFor(affiliate) : null;
  if (welcome) emails.push(welcome);
  await queue(tx, merchant.id, emails);
}

/**
 * The Owner answered an application. Approved, the Affiliate gets the welcome
 * a direct signup gets; declined, a short note. Both follow the affiliate
 * email switch. Each is sent once: a decline taken back by an approval sends
 * the welcome, and approving again sends nothing more.
 */
export async function notifyAffiliateDecided(tx: Tx, affiliateId: string, decision: "approve" | "decline"): Promise<void> {
  const affiliate = await tx.affiliate.findUnique({ where: { id: affiliateId }, select: JOINED_SELECT });
  if (!affiliate) return;
  const mail = await productMail(affiliate.merchant.id, tx);
  if (!mail?.emailAffiliates) return;
  if (decision === "approve") {
    const welcome = welcomeFor(affiliate);
    if (welcome) await queue(tx, affiliate.merchant.id, [welcome]);
    return;
  }
  await queue(tx, affiliate.merchant.id, [
    {
      key: `declined:${affiliate.id}`,
      email: declinedEmail({ to: affiliate.email, product: affiliate.merchant.name }),
    },
  ]);
}

/**
 * A commission just written. Only a referred customer's first one is
 * announced: renewals arrive every month for every subscriber and would bury
 * the one email that matters. A flagged sale goes to the Owner alone, since
 * the Affiliate may not earn it, and whatever the sales switch says, since it
 * needs their decision. A sale refunded before it was recorded is
 * not news.
 */
export async function notifyCommission(tx: Tx, commissionId: string): Promise<void> {
  const commission = await tx.commission.findUnique({
    where: { id: commissionId },
    select: {
      id: true,
      clickId: true,
      amount: true,
      currency: true,
      saleAmount: true,
      status: true,
      flagReason: true,
      payableAt: true,
      createdAt: true,
      affiliate: {
        select: {
          email: true,
          name: true,
          merchant: { select: { id: true, name: true, slug: true, domain: true } },
        },
      },
    },
  });
  if (!commission || commission.status === "VOIDED") return;
  const earlier = await tx.commission.count({
    where: { clickId: commission.clickId, id: { not: commission.id }, createdAt: { lte: commission.createdAt } },
  });
  if (earlier > 0) return;

  const { affiliate } = commission;
  const { merchant } = affiliate;
  const mail = await productMail(merchant.id, tx);
  if (!mail) return;

  const amount = formatMoney(commission.amount.toString(), commission.currency);
  const payableOn = formatDate(commission.payableAt);
  const href = ownerLink(`/dashboard/products/${merchant.slug}/commissions?commission=${commission.id}`);
  const emails: { key: string; email: OutgoingEmail }[] = [];

  if (commission.status === "FLAGGED") {
    // Not behind the sales switch: it asks the Owner for a decision.
    emails.push({
      key: `flagged:${commission.id}`,
      email: flaggedSaleEmail({
        to: mail.ownerEmail,
        product: merchant.name,
        affiliate,
        reason: flagReasonText(commission.flagReason)?.title ?? null,
        commission: amount,
        href: ownerLink(`/dashboard/products/${merchant.slug}/commissions?status=FLAGGED&commission=${commission.id}`),
      }),
    });
  } else {
    if (mail.notifyNewSales) {
      emails.push({
        key: `sale:${commission.id}`,
        email: newSaleEmail({
          to: mail.ownerEmail,
          product: merchant.name,
          affiliate,
          sale: commission.saleAmount ? formatMoney(commission.saleAmount.toString(), commission.currency) : null,
          commission: amount,
          payableOn,
          href,
        }),
      });
    }
    if (mail.emailAffiliates && merchant.domain) {
      emails.push({
        key: `earned:${commission.id}`,
        email: earnedEmail({
          to: affiliate.email,
          product: merchant.name,
          commission: amount,
          payableOn,
          href: `${originFor(merchant.domain)}/affiliates/dashboard/commissions`,
        }),
      });
    }
  }
  await queue(tx, merchant.id, emails);
}

/** A payout marked paid: one email for the whole of it. */
export async function notifyPaid(
  tx: Tx,
  args: { affiliateId: string; paidAt: Date; total: string; currency: string }
): Promise<void> {
  const affiliate = await tx.affiliate.findUnique({
    where: { id: args.affiliateId },
    select: { email: true, merchant: { select: { id: true, name: true, domain: true } } },
  });
  if (!affiliate) return;
  const mail = await productMail(affiliate.merchant.id, tx);
  if (!mail?.emailAffiliates || !affiliate.merchant.domain) return;
  await queue(tx, affiliate.merchant.id, [
    {
      key: `paid:${args.affiliateId}:${args.paidAt.getTime()}`,
      email: paidEmail({
        to: affiliate.email,
        product: affiliate.merchant.name,
        amount: formatMoney(args.total, args.currency),
        href: `${originFor(affiliate.merchant.domain)}/affiliates/dashboard/payouts`,
      }),
    },
  ]);
}

const SELF_SERVE_LINK_TTL_MS = 60 * 60_000;

/**
 * Emails a password link to an Affiliate who asked for one. Sent whatever the
 * switches say: it is asked for, not announced. It lasts an hour and replaces
 * no other link (see issueResetToken), so a stranger who knows the email
 * cannot void one the Owner copied for them. Answers false while the product
 * has email off.
 */
export async function emailPasswordLink(affiliateId: string): Promise<boolean> {
  const affiliate = await db.affiliate.findUnique({
    where: { id: affiliateId },
    select: { id: true, email: true, merchant: { select: { id: true, name: true, domain: true } } },
  });
  const domain = affiliate?.merchant.domain;
  if (!affiliate || !domain) return false;
  if (!(await productMail(affiliate.merchant.id))) return false;

  await db.$transaction(async (tx) => {
    const token = await issueResetToken(tx, affiliateId, SELF_SERVE_LINK_TTL_MS, { replace: false });
    await queue(tx, affiliate.merchant.id, [
      {
        key: `password:${token.id}`,
        email: passwordLinkEmail({
          to: affiliate.email,
          product: affiliate.merchant.name,
          href: `${originFor(domain)}/affiliates/password?token=${token.rawToken}`,
        }),
      },
    ]);
  });
  return true;
}

/**
 * Emails every Affiliate an import wrote who has no password yet a link to
 * set one, since the import told them nothing. Each gets one invite ever:
 * pressing it again reaches only those not invited yet. A link the Owner
 * already handed out keeps working. Answers how many were invited, or null
 * while the product has email off.
 */
export async function inviteAffiliatesWithoutPassword(ownerId: string, merchantId: string): Promise<number | null> {
  const merchant = await db.merchant.findFirst({
    where: { id: merchantId, ownerId },
    select: { id: true, name: true, domain: true },
  });
  if (!merchant?.domain || !(await productMail(merchant.id))) return null;
  const domain = merchant.domain;

  const imported = await db.import.findMany({ where: { merchantId, status: "DONE" }, select: { summary: true } });
  const ids = imported.flatMap((i) => (i.summary as { createdAffiliateIds?: string[] } | null)?.createdAffiliateIds ?? []);
  const affiliates = await db.affiliate.findMany({
    where: { merchantId, id: { in: ids }, passwordHash: null },
    select: { id: true, email: true },
  });
  let invited = 0;
  for (const affiliate of affiliates) {
    if (!isSingleAddress(affiliate.email)) continue;
    const queued = await db.$transaction(async (tx) => {
      // One press at a time per affiliate, so a second press never issues a
      // link whose email is then dropped as a duplicate.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`invite:${affiliate.id}`}, 0))`;
      const sent = await tx.email.findFirst({
        where: { merchantId, dedupeKey: `invite:${affiliate.id}` },
        select: { id: true },
      });
      if (sent) return false;
      const token = await issueResetToken(tx, affiliate.id, LINK_TTL_MS, { replace: false });
      await queue(tx, merchant.id, [
        {
          key: `invite:${affiliate.id}`,
          email: inviteEmail({
            to: affiliate.email,
            product: merchant.name,
            href: `${originFor(domain)}/affiliates/password?token=${token.rawToken}`,
          }),
        },
      ]);
      return true;
    });
    if (queued) invited += 1;
  }
  return invited;
}
