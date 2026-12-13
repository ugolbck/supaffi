import * as z from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { db } from "@/lib/db";
import type { ApiKeyPrincipal } from "@/lib/apiKey";
import { listMerchantsForOwner } from "@/lib/merchant";
import { createProgram, listProgramsForMerchant, programDiscount, updateProgram, couponsForProgramForm } from "@/lib/program";
import { validateProgramInput, type ProgramFormValues } from "@/lib/programValidation";
import {
  decideAffiliate,
  findOwnedAffiliate,
  countWaitingAffiliates,
  getAffiliateDetails,
  listAffiliatePayments,
  listAffiliatesForMerchant,
  listQuietAffiliates,
  referralCounts,
  updateAffiliate,
} from "@/lib/affiliate";
import { validCustomRate } from "@/lib/affiliateInput";
import { createLink, linkUrl, listLinksWithStats } from "@/lib/affiliateLink";
import { addPromoCode, issuePromoCode, listPromoCodesWithStats, turnOffPromoCode } from "@/lib/promoCode";
import {
  COMMISSION_STATUSES,
  confirmCommissionFraud,
  dismissCommissionFlag,
  getCommissionTotals,
  listCommissions,
  voidCommission,
  type CommissionRow,
} from "@/lib/commission";
import { flagReasonText, voidReasonText } from "@/lib/commissionReason";
import {
  CHART_RANGES,
  attributedRevenue,
  getAffiliateMetrics,
  getOwedTotals,
  getPayableGroups,
  getProductMetrics,
  getTopAffiliates,
  getWebhookHealth,
  listPayouts,
  resolveRange,
  type ChartRange,
} from "@/lib/analytics";
import { getTrackingStatus } from "@/lib/tracking";
import { originFor } from "@/lib/url";
import { inviteToProgram } from "@/lib/programInvite";
import { methodLabel, parsePayoutDetails } from "@/lib/payoutMethod";
import { ToolError, ownedProduct, run, takeInvite, takeWrite } from "@/lib/mcp/context";

// Every tool acts as the key's Owner and goes through the same functions the
// dashboard's pages and actions call, so it gets their ownership checks and
// validation, never a copy of them. A tool only shapes what goes in and what
// comes back for an assistant to read.

const PAGE_SIZE = 50;

const product = z.string().min(1).max(100).describe("The product's id or slug, from list_products");
const id = (what: string) => z.string().min(1).max(100).describe(what);
const page = z.number().int().min(1).max(10_000).optional().describe("Page number, from 1. 50 rows per page.");
const rangeIds = CHART_RANGES.map((r) => r.id) as [ChartRange, ...ChartRange[]];
const range = z.enum(rangeIds).optional().describe("Time window. Defaults to 7d.");

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

function pages(total: number, at: number) {
  return { page: at, pageSize: PAGE_SIZE, total, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
}

async function ownedProgram(merchantId: string, ref: string) {
  const program = await db.program.findFirst({
    where: { merchantId, OR: [{ id: ref }, { slug: ref }] },
    select: { id: true, slug: true, name: true },
  });
  if (!program) throw new ToolError("Program not found on this product. Call list_programs for the ids and slugs.");
  return program;
}

async function affiliateOf(ownerId: string, merchantId: string, affiliateId: string) {
  const affiliate = await findOwnedAffiliate(ownerId, merchantId, affiliateId);
  if (!affiliate) throw new ToolError("Affiliate not found on this product. Call list_affiliates for the ids.");
  return affiliate;
}

/**
 * How an affiliate asked to be paid, without the account itself. An assistant
 * reports who to pay and how; the address or IBAN stays in the dashboard and
 * the payout files, rather than going to whichever AI service is connected.
 */
function payoutMethod(details: string | null) {
  if (!details?.trim()) return { method: null, detailsGiven: false };
  return { method: methodLabel(parsePayoutDetails(details).method), detailsGiven: true };
}

/** Why an unpaid commission is not payable yet, in words, or null. */
function heldBecause(row: CommissionRow, now: Date): string | null {
  if (row.status === "FLAGGED") return `Flagged for review: ${flagReasonText(row.flagReason)?.title ?? "possible self referral"}`;
  if (row.disputed) return "The customer opened a payment dispute";
  if (row.status === "PENDING" && row.payableAt > now) return `In its holding period until ${row.payableAt.toISOString().slice(0, 10)}`;
  return null;
}

function commissionView(row: CommissionRow, now: Date) {
  return {
    id: row.id,
    status: row.status,
    amount: row.amount,
    currency: row.currency,
    saleAmount: row.saleAmount,
    amountBeforeRefund: row.grossAmount,
    createdAt: row.createdAt,
    payableAt: row.payableAt,
    paidAt: row.paidAt,
    heldBecause: heldBecause(row, now),
    flag: flagReasonText(row.flagReason),
    voidedAt: row.voidedAt,
    voidReason: voidReasonText(row.voidReason, "owner"),
    paymentRef: row.paymentRef,
    affiliate: { id: row.affiliateId, name: row.affiliateName, email: row.affiliateEmail },
    referral: {
      clickedAt: row.click.at,
      linkCode: row.click.linkCode,
      promoCode: row.promoCode?.code ?? null,
      selfReferralConfirmed: row.click.selfReferralConfirmed,
    },
    isRefundAdjustment: row.isAdjustment,
  };
}

function registerReadTools(server: McpServer, ownerId: string) {
  server.registerTool(
    "list_products",
    {
      title: "List products",
      description:
        "Every product (merchant) on this Supaffi account, each with its own affiliate program. Start here: every other tool takes a product id or slug.",
      inputSchema: z.object({}),
      annotations: READ,
    },
    () =>
      run(async () => {
        const products = await listMerchantsForOwner(ownerId);
        return Promise.all(
          products.map(async (p) => {
            const full = await db.merchant.findFirst({
              where: { id: p.id, ownerId },
              select: { websiteUrl: true, paymentProvider: true, paymentSandbox: true, createdAt: true },
            });
            return {
              id: p.id,
              slug: p.slug,
              name: p.name,
              affiliateDomain: p.domain || null,
              website: full?.websiteUrl,
              paymentProvider: full?.paymentProvider,
              testMode: full?.paymentSandbox,
              setupFinished: p.onboardingCompletedAt !== null,
              createdAt: full?.createdAt,
            };
          })
        );
      })
  );

  server.registerTool(
    "get_report",
    {
      title: "Product report",
      description:
        "A product's performance over a time window: clicks, sales, conversion rate, revenue from referred customers, commissions earned, what is owed and payable now, new affiliates, flagged commissions, the top affiliates, the same figures for the window before, and whether payment events and tracking are arriving. Use for weekly or monthly reports.",
      inputSchema: z.object({ product, range }),
      annotations: READ,
    },
    ({ product: ref, range: r }) =>
      run(async () => {
        const p = await ownedProduct(ownerId, ref);
        const chosen = r ?? "7d";
        const metrics = await getProductMetrics(ownerId, p.id, chosen);
        const created = await db.merchant.findFirst({ where: { id: p.id, ownerId }, select: { createdAt: true } });
        const window = resolveRange(chosen, new Date(), created!.createdAt);
        const [revenue, owed, top, webhooks, tracking] = await Promise.all([
          attributedRevenue(ownerId, { from: window.since, to: window.until }, p.id),
          getOwedTotals(ownerId, p.id),
          getTopAffiliates(ownerId, p.id, 5, window),
          getWebhookHealth(ownerId, p.id),
          getTrackingStatus(p.id),
        ]);
        return {
          product: { id: p.id, slug: p.slug, name: p.name },
          window: { range: chosen, from: window.since, to: window.until },
          clicks: metrics.clicks,
          sales: metrics.conversions,
          conversionRatePercent: metrics.conversionRate,
          revenueFromReferredSales: metrics.revenue,
          attributedRevenueLiveMode: revenue,
          thisWindow: metrics.current.amounts,
          previousWindow: metrics.previous,
          newAffiliates: metrics.signups,
          applicationsWaiting: await countWaitingAffiliates(p.id),
          owedToAffiliates: owed.owed,
          payableNow: owed.payableNow,
          paidAllTime: metrics.paid,
          flaggedCommissionsToReview: metrics.flagged,
          topAffiliates: top,
          paymentEvents: { lastAt: webhooks.lastEventAt, last24h: webhooks.last24h },
          tracking,
          series: metrics.series.map((d) => ({ date: d.date, clicks: d.clicks, sales: d.conversions, signups: d.signups, amounts: d.amounts })),
        };
      })
  );

  server.registerTool(
    "list_programs",
    {
      title: "List programs",
      description:
        "A product's programs (commission tiers): rate, how long commissions last, attribution window, holding period, minimum payout, whether signup is open, the customer discount, the signup link and how many affiliates are in each.",
      inputSchema: z.object({ product }),
      annotations: READ,
    },
    ({ product: ref }) =>
      run(async () => {
        const p = await ownedProduct(ownerId, ref);
        const programs = await listProgramsForMerchant(ownerId, p.id);
        return programs.map((program) => ({
          ...program,
          defaultCommissionRate: String(program.defaultCommissionRate),
          signupLink: p.domain ? `${originFor(p.domain)}/affiliates/signup/${program.slug}` : null,
        }));
      })
  );

  server.registerTool(
    "list_affiliates",
    {
      title: "List affiliates",
      description:
        "A product's affiliates, applications waiting for approval first, then those with the most sales: status, program, commission rate, clicks, sales and money earned per currency, and their main referral link. Filter by program or search by name, email or referral code. Declined applications are listed only with declined: true.",
      inputSchema: z.object({
        product,
        program: id("Only this program, by id or slug").optional(),
        declined: z.boolean().optional().describe("List declined applications instead"),
        search: z.string().max(200).optional().describe("Matches a name, an email or a referral code"),
        page,
      }),
      annotations: READ,
    },
    ({ product: ref, program, search, declined, page: at = 1 }) =>
      run(async () => {
        const p = await ownedProduct(ownerId, ref);
        const programId = program ? (await ownedProgram(p.id, program)).id : null;
        const { rows, total } = await listAffiliatesForMerchant(
          ownerId,
          p.id,
          { programId, query: search ?? null, declined: declined ?? false },
          { page: at, pageSize: PAGE_SIZE }
        );
        return {
          ...pages(total, at),
          affiliates: rows.map((a) => ({
            id: a.id,
            name: a.name,
            email: a.email,
            status: a.status,
            program: { id: a.programId, name: a.programName },
            commissionRatePercent: a.commissionRate,
            rateIsCustom: a.rateIsOverride,
            clicks: a.clicks,
            sales: a.conversions,
            earned: a.earned,
            referralLink: a.referralCode ? linkUrl(p.websiteUrl, { code: a.referralCode, destinationPath: a.destinationPath }) : null,
            joinedAt: a.createdAt,
          })),
        };
      })
  );

  server.registerTool(
    "get_affiliate",
    {
      title: "Affiliate details",
      description:
        "Everything about one affiliate: program and rate, clicks, sales and money in a time window and the one before, what they are owed and were paid, every referral link and promo code with its own results, referred subscribers still paying, recent commissions, payout history and how they want to be paid (the method, not the account).",
      inputSchema: z.object({ product, affiliate: id("The affiliate's id, from list_affiliates"), range }),
      annotations: READ,
    },
    ({ product: ref, affiliate: affiliateId, range: r }) =>
      run(async () => {
        const p = await ownedProduct(ownerId, ref);
        const a = await affiliateOf(ownerId, p.id, affiliateId);
        const [program, metrics, details, links, promoCodes, referrals, payouts] = await Promise.all([
          db.program.findFirst({ where: { id: a.programId, merchantId: p.id }, select: { id: true, name: true, defaultCommissionRate: true } }),
          getAffiliateMetrics(a.id, r ?? "7d"),
          getAffiliateDetails(ownerId, p.id, [a.id], 20),
          listLinksWithStats(a.id),
          listPromoCodesWithStats(a.id),
          referralCounts(a.id),
          listAffiliatePayments(a.id),
        ]);
        return {
          id: a.id,
          name: a.name,
          email: a.email,
          status: a.status,
          joinedAt: a.createdAt,
          hasPassword: a.hasPassword,
          payout: payoutMethod(a.payoutDetails),
          program: program && { id: program.id, name: program.name },
          commissionRatePercent: a.customCommissionRate ?? program?.defaultCommissionRate.toString(),
          rateIsCustom: a.customCommissionRate !== null,
          window: { range: r ?? "7d", clicks: metrics.clicks, sales: metrics.conversions, conversionRatePercent: metrics.conversionRate, amounts: metrics.current.amounts },
          previousWindow: metrics.previous,
          owed: { pending: metrics.pending, payable: metrics.payable, total: metrics.unpaid },
          paidAllTime: metrics.paid,
          referredSubscribers: referrals,
          links: links.map((l) => ({ ...l, url: linkUrl(p.websiteUrl, l) })),
          promoCodes,
          recentCommissions: details[a.id]?.commissions ?? [],
          payouts,
        };
      })
  );

  server.registerTool(
    "top_affiliates",
    {
      title: "Top affiliates",
      description: "The affiliates who earned the most in a time window, with clicks, sales and earnings. Use to decide who to reward.",
      inputSchema: z.object({ product, range, limit: z.number().int().min(1).max(50).optional().describe("How many. Defaults to 10.") }),
      annotations: READ,
    },
    ({ product: ref, range: r, limit }) =>
      run(async () => {
        const p = await ownedProduct(ownerId, ref);
        const created = await db.merchant.findFirst({ where: { id: p.id, ownerId }, select: { createdAt: true } });
        const window = resolveRange(r ?? "7d", new Date(), created!.createdAt);
        return {
          window: { range: r ?? "7d", from: window.since, to: window.until },
          affiliates: await getTopAffiliates(ownerId, p.id, limit ?? 10, window),
        };
      })
  );

  server.registerTool(
    "quiet_affiliates",
    {
      title: "Quiet affiliates",
      description:
        "Affiliates with no click and no sale in the last N days (who joined before that), those who sold before first, with when they last brought a click or a sale. Use to find who went quiet.",
      inputSchema: z.object({ product, days: z.number().int().min(1).max(3650).optional().describe("Defaults to 30"), page }),
      annotations: READ,
    },
    ({ product: ref, days, page: at = 1 }) =>
      run(async () => {
        const p = await ownedProduct(ownerId, ref);
        const { rows, total } = await listQuietAffiliates(ownerId, p.id, days ?? 30, { page: at, pageSize: PAGE_SIZE });
        return { days: days ?? 30, ...pages(total, at), affiliates: rows };
      })
  );

  server.registerTool(
    "list_commissions",
    {
      title: "List commissions",
      description:
        "A product's commissions, newest first, with status (PENDING, PAYABLE, FLAGGED, PAID, VOIDED), amount, the sale, why an unpaid one is held (holding period, flag for review, payment dispute), void reasons and the referral behind it. Also the count and money per status for the whole product.",
      inputSchema: z.object({
        product,
        status: z.enum(COMMISSION_STATUSES as [string, ...string[]]).optional(),
        affiliate: id("Only this affiliate, by id").optional(),
        currency: z.string().regex(/^[a-z]{3}$/).optional().describe("Lowercase ISO code, e.g. usd"),
        search: z.string().max(200).optional().describe("Matches a payment reference or an affiliate's name or email"),
        page,
      }),
      annotations: READ,
    },
    ({ product: ref, status, affiliate, currency, search, page: at = 1 }) =>
      run(async () => {
        const p = await ownedProduct(ownerId, ref);
        const [list, totals] = await Promise.all([
          listCommissions(
            ownerId,
            p.id,
            {
              status: (status as CommissionRow["status"] | undefined) ?? null,
              affiliateId: affiliate ?? null,
              currency: currency ?? null,
              query: search ?? null,
            },
            { page: at, pageSize: PAGE_SIZE }
          ),
          getCommissionTotals(ownerId, p.id),
        ]);
        const now = new Date();
        return { totalsByStatus: totals, ...pages(list.total, at), commissions: list.rows.map((row) => commissionView(row, now)) };
      })
  );

  server.registerTool(
    "list_payouts_due",
    {
      title: "Payouts due",
      description:
        "What each affiliate can be paid now, per currency, with how they want to be paid (the method, not the account), and balances still below their program's minimum payout. Also the product's total owed and payable now. Paying happens in the dashboard.",
      inputSchema: z.object({ product }),
      annotations: READ,
    },
    ({ product: ref }) =>
      run(async () => {
        const p = await ownedProduct(ownerId, ref);
        const [groups, owed] = await Promise.all([getPayableGroups(ownerId, p.id), getOwedTotals(ownerId, p.id)]);
        const due = groups.map(({ commissions: _rows, commissionIds, shortfall, payoutDetails, ...g }) => ({
          ...g,
          payout: payoutMethod(payoutDetails),
          commissions: commissionIds.length,
          belowMinimum: shortfall,
        }));
        return {
          owed: owed.owed,
          payableNow: owed.payableNow,
          readyToPay: due.filter((g) => !g.belowMinimum),
          belowMinimumPayout: due.filter((g) => g.belowMinimum),
        };
      })
  );

  server.registerTool(
    "list_payouts",
    {
      title: "Payout history",
      description: "Payouts already recorded, newest first: affiliate, amount, currency, date, method and reference.",
      inputSchema: z.object({ product, currency: z.string().regex(/^[a-z]{3}$/).optional(), page }),
      annotations: READ,
    },
    ({ product: ref, currency, page: at = 1 }) =>
      run(async () => {
        const p = await ownedProduct(ownerId, ref);
        const { rows, total, currencies } = await listPayouts(ownerId, p.id, { page: at, pageSize: PAGE_SIZE }, { currency: currency ?? null, method: null });
        return { currencies, ...pages(total, at), payouts: rows };
      })
  );

  server.registerTool(
    "list_discounts",
    {
      title: "List discounts",
      description:
        "The coupons in the product's payment provider that a program can offer customers through affiliate promo codes. Asks the payment provider, so it can fail when the key lacks access.",
      inputSchema: z.object({ product }),
      annotations: { ...READ, openWorldHint: true },
    },
    ({ product: ref }) =>
      run(async () => {
        const p = await ownedProduct(ownerId, ref);
        const merchant = await db.merchant.findFirst({ where: { id: p.id, ownerId }, select: { paymentKeyEnc: true, paymentProvider: true } });
        const provider = merchant?.paymentProvider === "POLAR" ? "Polar" : "Stripe";
        if (!merchant?.paymentKeyEnc) return { discounts: [], note: "No payment provider connected" };
        const list = await couponsForProgramForm(ownerId, p.id);
        if (!list) return { discounts: [], note: `${provider} has no discounts Supaffi can use` };
        if (!list.ok) throw new ToolError(list.error);
        return list.coupons.length > 0 ? { discounts: list.coupons } : { discounts: [], note: `No discounts in ${provider} yet` };
      })
  );
}

const programFields = {
  name: z.string().max(100),
  commissionRatePercent: z.number().gt(0).max(100),
  duration: z.enum(["ONE_TIME", "FIXED_MONTHS", "FOREVER"]).describe("How long a referral earns: its first payment, a number of months, or for as long as the customer pays"),
  durationMonths: z.number().int().min(1).max(1200).optional().describe("Required with FIXED_MONTHS"),
  attributionWindowDays: z.number().int().min(1).max(3650).describe("How long after a click a purchase still counts"),
  holdingPeriodDays: z.number().int().min(1).max(3650).describe("How long a commission waits before it can be paid, to cover refunds"),
  minimumPayout: z.number().min(0).nullable().optional().describe("Smallest balance paid out, in the currency's major units. null or 0 for none."),
  signupOpen: z.boolean().describe("Whether anyone with the signup link can join. Closed: only affiliates you move in or invite."),
  approveAffiliates: z.boolean().optional().describe("Whether people who sign up wait for your approval before they can earn. Invited affiliates skip it. Defaults to false."),
  discount: z.string().max(200).nullable().optional().describe("A coupon id from list_discounts that the program's promo codes give customers. null removes it."),
};

/** Runs program input through the dashboard form's own validation and discount lookup. */
async function programInput(
  ownerId: string,
  merchantId: string,
  programId: string | null,
  input: {
    name: string;
    commissionRatePercent: number;
    duration: string;
    durationMonths?: number | null;
    attributionWindowDays: number;
    holdingPeriodDays: number;
    minimumPayout?: number | null;
    signupOpen: boolean;
    approveAffiliates?: boolean;
    discount?: string | null;
  }
) {
  const values: ProgramFormValues = {
    name: input.name,
    defaultCommissionRate: String(input.commissionRatePercent),
    commissionDurationType: input.duration,
    commissionDurationMonths: input.durationMonths == null ? "" : String(input.durationMonths),
    attributionWindowDays: String(input.attributionWindowDays),
    holdingPeriodDays: String(input.holdingPeriodDays),
    minimumPayout: input.minimumPayout == null ? "" : String(input.minimumPayout),
  };
  const result = validateProgramInput(values);
  if (result.error !== null) throw new ToolError(result.error);
  let coupon = {};
  if (input.discount !== undefined) {
    const picked = await programDiscount(ownerId, merchantId, programId, input.discount ?? "");
    if (picked.error !== null) throw new ToolError(picked.error);
    coupon = { discountRef: picked.discountRef, discountLabel: picked.discountLabel };
  }
  return {
    ...result.parsed,
    signupOpen: input.signupOpen,
    ...(input.approveAffiliates !== undefined ? { approveAffiliates: input.approveAffiliates } : {}),
    ...coupon,
  };
}

function registerWriteTools(server: McpServer, principal: ApiKeyPrincipal) {
  const { ownerId } = principal;
  const write = (work: () => Promise<unknown>) =>
    run(async () => {
      takeWrite(principal);
      return work();
    });

  server.registerTool(
    "create_program",
    {
      title: "Create program",
      description: "Adds a program (commission tier) to a product.",
      inputSchema: z.object({ product, ...programFields }),
      annotations: WRITE,
    },
    ({ product: ref, ...input }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        const created = await createProgram(ownerId, p.id, await programInput(ownerId, p.id, null, input));
        return { created, signupLink: p.domain ? `${originFor(p.domain)}/affiliates/signup/${created.slug}` : null };
      })
  );

  server.registerTool(
    "update_program",
    {
      title: "Update program",
      description:
        "Changes a program's terms. Give only the fields to change. New terms apply to new referrals; customers already referred keep the terms they were referred under.",
      inputSchema: z.object({ product, program: id("The program's id or slug"), ...z.object(programFields).partial().shape }),
      annotations: WRITE,
    },
    ({ product: ref, program: programRef, ...changes }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        const program = await ownedProgram(p.id, programRef);
        const current = (await listProgramsForMerchant(ownerId, p.id)).find((x) => x.id === program.id)!;
        const merged = {
          name: changes.name ?? current.name,
          commissionRatePercent: changes.commissionRatePercent ?? Number(current.defaultCommissionRate),
          duration: changes.duration ?? current.commissionDurationType,
          durationMonths: changes.durationMonths !== undefined ? changes.durationMonths : current.commissionDurationMonths,
          attributionWindowDays: changes.attributionWindowDays ?? current.attributionWindowDays,
          holdingPeriodDays: changes.holdingPeriodDays ?? current.holdingPeriodDays,
          minimumPayout: changes.minimumPayout !== undefined ? changes.minimumPayout : current.minimumPayout === null ? null : Number(current.minimumPayout),
          signupOpen: changes.signupOpen ?? current.signupOpen,
          approveAffiliates: changes.approveAffiliates ?? current.approveAffiliates,
          ...(changes.discount !== undefined ? { discount: changes.discount } : {}),
        };
        await updateProgram(ownerId, p.id, program.id, await programInput(ownerId, p.id, program.id, merged));
        return (await listProgramsForMerchant(ownerId, p.id)).find((x) => x.id === program.id);
      })
  );

  server.registerTool(
    "invite_affiliate",
    {
      title: "Invite to a program",
      description:
        "Invites someone to join a program, open or closed, by email. They get a link to the program's signup page, where they choose their own password and referral link; nothing is created until they sign up. With the product's email off nothing is sent, so share the returned link with them. The link works for 14 days.",
      inputSchema: z.object({ product, program: id("The program's id or slug"), email: z.string().max(320) }),
      annotations: { ...WRITE, openWorldHint: true },
    },
    ({ product: ref, program: programRef, email }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        const program = await ownedProgram(p.id, programRef);
        takeInvite(ownerId);
        const invite = await inviteToProgram(ownerId, p.id, program.id, email);
        if ("error" in invite) throw new ToolError(invite.error);
        return {
          invited: invite.email,
          program: program.name,
          inviteLink: invite.url,
          emailed: invite.emailed,
          ...(invite.emailed ? {} : { note: "Email is off for this product, so nothing was sent. Share the invite link with them." }),
        };
      })
  );

  server.registerTool(
    "move_affiliates",
    {
      title: "Move affiliates to a program",
      description:
        "Moves one or more affiliates to another program of the same product. Their new referrals earn on the new program's terms; customers they already referred keep the old terms.",
      inputSchema: z.object({
        product,
        affiliates: z.array(z.string().min(1).max(100)).min(1).max(100).describe("Affiliate ids"),
        program: id("The target program's id or slug"),
      }),
      annotations: WRITE,
    },
    ({ product: ref, affiliates, program: programRef }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        const program = await ownedProgram(p.id, programRef);
        const results: { affiliate: string; moved: boolean; error?: string }[] = [];
        for (const affiliateId of new Set(affiliates)) {
          try {
            await updateAffiliate(ownerId, p.id, affiliateId, { programId: program.id });
            results.push({ affiliate: affiliateId, moved: true });
          } catch (err) {
            if (!(err instanceof Error && err.constructor === Error)) throw err;
            results.push({ affiliate: affiliateId, moved: false, error: err.message });
          }
        }
        return { program: program.name, results };
      })
  );

  server.registerTool(
    "approve_affiliate",
    {
      title: "Approve affiliate",
      description:
        "Approves an application (a PENDING affiliate), or takes back a decline. From then on their link tracks clicks and they earn. They get the welcome email when the product's email is on.",
      inputSchema: z.object({ product, affiliate: id("The affiliate's id, from list_affiliates") }),
      annotations: WRITE,
    },
    ({ product: ref, affiliate }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        const a = await affiliateOf(ownerId, p.id, affiliate);
        if (!(await decideAffiliate(ownerId, p.id, a.id, "approve"))) throw new ToolError("This affiliate is already active.");
        return { affiliate: a.id, status: "ACTIVE" };
      })
  );

  server.registerTool(
    "decline_affiliate",
    {
      title: "Decline affiliate",
      description:
        "Declines an application (a PENDING affiliate). They cannot use the affiliate dashboard and their link never tracks. Only an application can be declined, not an active affiliate. approve_affiliate takes it back.",
      inputSchema: z.object({ product, affiliate: id("The affiliate's id, from list_affiliates") }),
      annotations: WRITE,
    },
    ({ product: ref, affiliate }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        const a = await affiliateOf(ownerId, p.id, affiliate);
        if (!(await decideAffiliate(ownerId, p.id, a.id, "decline"))) throw new ToolError("Only an application waiting for approval can be declined.");
        return { affiliate: a.id, status: "DECLINED" };
      })
  );

  server.registerTool(
    "set_affiliate_rate",
    {
      title: "Set affiliate rate",
      description: "Gives an affiliate their own commission rate, or null to go back to their program's rate.",
      inputSchema: z.object({
        product,
        affiliate: id("The affiliate's id"),
        commissionRatePercent: z.number().nullable().describe("Above 0 and up to 100, or null for the program's rate"),
      }),
      annotations: WRITE,
    },
    ({ product: ref, affiliate, commissionRatePercent: rate }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        if (rate !== null && !validCustomRate(rate)) throw new ToolError("Commission rate must be greater than 0 and no more than 100");
        await updateAffiliate(ownerId, p.id, affiliate, { customCommissionRate: rate });
        return { affiliate, commissionRatePercent: rate ?? "program default" };
      })
  );

  server.registerTool(
    "create_affiliate_link",
    {
      title: "Create referral link",
      description: "Adds a referral link for an affiliate, optionally pointing at a page of the product's site, e.g. /pricing.",
      inputSchema: z.object({
        product,
        affiliate: id("The affiliate's id"),
        code: z.string().max(100).describe("Lowercase letters, digits and dashes. Unique across this Supaffi."),
        destinationPath: z.string().max(500).optional().describe("A path on the product's site, e.g. /pricing. The home page when left out."),
      }),
      annotations: WRITE,
    },
    ({ product: ref, affiliate, code, destinationPath }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        const a = await affiliateOf(ownerId, p.id, affiliate);
        const created = await createLink(a.id, { code, destinationPath: destinationPath ?? "" });
        if ("error" in created) throw new ToolError(created.error);
        const link = await db.affiliateLink.findFirst({ where: { id: created.id, affiliateId: a.id }, select: { id: true, code: true, destinationPath: true } });
        return { link, url: link && linkUrl(p.websiteUrl, link) };
      })
  );

  server.registerTool(
    "issue_promo_code",
    {
      title: "Issue promo code",
      description:
        "Creates a promo code in the payment provider from the affiliate's program discount and gives it to the affiliate. Customers who use it are credited to them.",
      inputSchema: z.object({ product, affiliate: id("The affiliate's id"), code: z.string().max(100).describe("What customers type, e.g. ALICE20") }),
      annotations: { ...WRITE, openWorldHint: true },
    },
    ({ product: ref, affiliate, code }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        const result = await issuePromoCode(ownerId, p.id, affiliate, code);
        if (!result.ok) throw new ToolError(result.error);
        return { affiliate, promoCodes: await listPromoCodesWithStats((await affiliateOf(ownerId, p.id, affiliate)).id) };
      })
  );

  server.registerTool(
    "add_promo_code",
    {
      title: "Link promo code",
      description: "Gives an affiliate a promo code that already exists in the payment provider, found by its text.",
      inputSchema: z.object({ product, affiliate: id("The affiliate's id"), code: z.string().max(100) }),
      annotations: { ...WRITE, openWorldHint: true },
    },
    ({ product: ref, affiliate, code }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        const result = await addPromoCode(ownerId, p.id, affiliate, code);
        if (!result.ok) throw new ToolError(result.error);
        return { affiliate, promoCodes: await listPromoCodesWithStats((await affiliateOf(ownerId, p.id, affiliate)).id) };
      })
  );

  server.registerTool(
    "turn_off_promo_code",
    {
      title: "Turn off promo code",
      description: "Stops a promo code crediting its affiliate. A code Supaffi issued is also turned off in the payment provider. Its past sales stay counted.",
      inputSchema: z.object({ product, affiliate: id("The affiliate's id"), promoCode: id("The promo code's id, from get_affiliate") }),
      annotations: { ...DESTRUCTIVE, openWorldHint: true },
    },
    ({ product: ref, affiliate, promoCode }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        // The dashboard's turn off answers ok for a code that is not there,
        // which an assistant would report as done.
        const exists = await db.affiliatePromoCode.findFirst({
          where: { id: promoCode, affiliateId: affiliate, merchantId: p.id, merchant: { ownerId } },
          select: { id: true },
        });
        if (!exists) throw new ToolError("Promo code not found on this affiliate. Call get_affiliate for the ids.");
        const result = await turnOffPromoCode(ownerId, p.id, affiliate, promoCode);
        if (!result.ok) throw new ToolError(result.error);
        return { turnedOff: promoCode };
      })
  );

  server.registerTool(
    "approve_flagged_commission",
    {
      title: "Approve flagged commission",
      description:
        "Clears the review flag on a FLAGGED commission: it becomes payable once its holding period is over and no dispute holds it.",
      inputSchema: z.object({ product, commission: id("The commission's id") }),
      annotations: WRITE,
    },
    ({ product: ref, commission }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        await dismissCommissionFlag(ownerId, p.id, commission);
        return commissionStatus(p.id, commission);
      })
  );

  server.registerTool(
    "confirm_self_referral",
    {
      title: "Confirm self referral",
      description:
        "Rules that a commission's referral was the affiliate buying through their own link, or for a sale flagged for another reason, that it was fraud. Voids every unpaid commission from that referral and stops it earning again. Cannot be undone.",
      inputSchema: z.object({ product, commission: id("The commission's id") }),
      annotations: DESTRUCTIVE,
    },
    ({ product: ref, commission }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        await confirmCommissionFraud(ownerId, p.id, commission);
        return commissionStatus(p.id, commission);
      })
  );

  server.registerTool(
    "void_commission",
    {
      title: "Void commission",
      description: "Cancels an unpaid commission so it is never paid, with a reason. Cannot be undone. A paid commission cannot be voided.",
      inputSchema: z.object({ product, commission: id("The commission's id"), reason: z.string().min(1).max(200) }),
      annotations: DESTRUCTIVE,
    },
    ({ product: ref, commission, reason }) =>
      write(async () => {
        const p = await ownedProduct(ownerId, ref);
        await voidCommission(ownerId, p.id, commission, reason.trim() || "voided by owner");
        return commissionStatus(p.id, commission);
      })
  );
}

async function commissionStatus(merchantId: string, commissionId: string) {
  return db.commission.findFirst({
    where: { id: commissionId, affiliate: { merchantId } },
    select: { id: true, status: true, payableAt: true, voidReason: true },
  });
}

/**
 * The tools a key may use. A read only key gets no write tool at all, so an
 * assistant never sees one it would be refused.
 */
export function registerTools(server: McpServer, principal: ApiKeyPrincipal): void {
  registerReadTools(server, principal.ownerId);
  if (principal.canWrite) registerWriteTools(server, principal);
}
