import { db } from "@/lib/db";
import { assertOwnsMerchant } from "@/lib/ownership";
import { Prisma } from "@prisma/client";
import { notifyPaid } from "@/lib/notify";
import { MAX_NOTE, MAX_REFERENCE, MAX_SHOWN } from "@/lib/payoutLimits";
import { parsePayoutDetails } from "@/lib/payoutMethod";

export type CommissionStatus = "PENDING" | "PAYABLE" | "PAID" | "VOIDED" | "FLAGGED";

export const COMMISSION_STATUSES: readonly CommissionStatus[] = [
  "PENDING",
  "PAYABLE",
  "FLAGGED",
  "PAID",
  "VOIDED",
];

export type CommissionFilters = {
  /** Null means every status. */
  status: CommissionStatus | null;
  affiliateId: string | null;
  currency: string | null;
  /** Matches a Stripe payment reference, or an affiliate's name or email. */
  query: string | null;
};

export type CommissionRow = {
  id: string;
  amount: string;
  currency: string;
  status: CommissionStatus;
  createdAt: Date;
  payableAt: Date;
  paidAt: Date | null;
  voidedAt: Date | null;
  flagReason: string | null;
  voidReason: string | null;
  /** What this commission was before a partial refund reduced it. Null when unchanged. */
  grossAmount: string | null;
  /** What the customer paid for this sale. Null on rows older than the column. */
  saleAmount: string | null;
  /**
   * Set when the program took the payment fee off the sale: what the
   * commission was computed on, and the fee taken off. `fee` is null when no
   * fee was reported, so the commission was computed on the whole sale.
   */
  afterFees: { base: string; fee: string | null } | null;
  paymentRef: string | null;
  affiliateId: string;
  affiliateName: string | null;
  affiliateEmail: string;
  /** A refund adjustment row an older version wrote. None are written any more. */
  isAdjustment: boolean;
  /** Unpaid and held back from payment by an open dispute. */
  disputed: boolean;
  /**
   * The click this sale was attributed to, the link it arrived through, and
   * whether the Owner already confirmed that referral as a self referral.
   */
  click: { at: Date; linkCode: string | null; destinationPath: string | null; selfReferralConfirmed: boolean };
  /**
   * Set when a promo code earned the sale instead of a click: the code, or
   * null once the Owner took it away from the affiliate.
   */
  promoCode: { code: string | null } | null;
};

export const COMMISSIONS_PAGE_SIZE = 25;

function whereFor(merchantId: string, filters: CommissionFilters) {
  const query = filters.query?.trim();

  return {
    affiliate: {
      merchantId,
      ...(filters.affiliateId ? { id: filters.affiliateId } : {}),
    },
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.currency ? { currency: filters.currency } : {}),
    ...(query
      ? {
          OR: [
            { paymentRef: { contains: query, mode: "insensitive" as const } },
            { affiliate: { merchantId, email: { contains: query, mode: "insensitive" as const } } },
            { affiliate: { merchantId, name: { contains: query, mode: "insensitive" as const } } },
          ],
        }
      : {}),
  };
}

/**
 * One ledger for every commission, whatever state it is in.
 *
 * There is no separate payable view and no separate flagged view. Splitting
 * them meant a commission the Owner had just been told about was invisible
 * until its Holding Period expired, and it took two paginated screens to
 * answer "what does this affiliate have outstanding".
 */
export async function listCommissions(
  ownerId: string,
  merchantId: string,
  filters: CommissionFilters,
  { page, pageSize }: { page: number; pageSize: number }
): Promise<{ rows: CommissionRow[]; total: number }> {
  await assertOwnsMerchant(ownerId, merchantId);

  const where = whereFor(merchantId, filters);

  const [total, rows] = await Promise.all([
    db.commission.count({ where }),
    db.commission.findMany({
      where,
      select: {
        id: true,
        amount: true,
        currency: true,
        status: true,
        createdAt: true,
        payableAt: true,
        paidAt: true,
        voidedAt: true,
        flagReason: true,
        voidReason: true,
        grossAmount: true,
        saleAmount: true,
        afterFees: true,
        feeTakenOff: true,
        paymentRef: true,
        adjustsCommissionId: true,
        disputeOpenedAt: true,
        affiliate: { select: { id: true, name: true, email: true } },
        click: {
          select: {
            createdAt: true,
            fraudConfirmedAt: true,
            // Nullable: deleting a link leaves its clicks behind, and
            // attribution reads the affiliate, not the link.
            link: { select: { code: true, destinationPath: true } },
            promoCheckoutRef: true,
            promoCode: { select: { code: true } },
          },
        },
      },
      // Newest first: the ledger is read to find out what just happened far
      // more often than to audit the beginning of time. On the payable tab
      // the sales come before the refund adjustments against them, which
      // are recent by nature and otherwise filled the first page.
      orderBy:
        filters.status === "PAYABLE"
          ? [{ adjustsCommissionId: { sort: "asc", nulls: "first" } }, { createdAt: "desc" }]
          : { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  return {
    total,
    rows: rows.map((c) => ({
      id: c.id,
      amount: c.amount.toFixed(2),
      currency: c.currency,
      status: c.status as CommissionStatus,
      createdAt: c.createdAt,
      payableAt: c.payableAt,
      paidAt: c.paidAt,
      voidedAt: c.voidedAt,
      flagReason: c.flagReason,
      voidReason: c.voidReason,
      grossAmount: c.grossAmount ? c.grossAmount.toFixed(2) : null,
      saleAmount: c.saleAmount ? c.saleAmount.toFixed(2) : null,
      afterFees:
        c.afterFees && c.saleAmount
          ? {
              base: (c.feeTakenOff ? c.saleAmount.sub(c.feeTakenOff) : c.saleAmount).toFixed(2),
              fee: c.feeTakenOff ? c.feeTakenOff.toFixed(2) : null,
            }
          : null,
      paymentRef: c.paymentRef,
      affiliateId: c.affiliate.id,
      affiliateName: c.affiliate.name,
      affiliateEmail: c.affiliate.email,
      isAdjustment: c.adjustsCommissionId !== null,
      // A voided or paid row can keep the date a dispute began; only an unpaid
      // one is still held by it.
      disputed: c.disputeOpenedAt !== null && ["PENDING", "PAYABLE", "FLAGGED"].includes(c.status),
      click: {
        at: c.click.createdAt,
        linkCode: c.click.link?.code ?? null,
        destinationPath: c.click.link?.destinationPath ?? null,
        selfReferralConfirmed: c.click.fraudConfirmedAt !== null,
      },
      promoCode: c.click.promoCheckoutRef !== null ? { code: c.click.promoCode?.code ?? null } : null,
    })),
  };
}

export type StatusTotal = {
  status: CommissionStatus;
  count: number;
  /** One entry per currency, since amounts are never converted. */
  amounts: { currency: string; total: string }[];
};

/**
 * Count and money per status, across the whole Merchant.
 *
 * Deliberately not filtered by the current view: these double as the status
 * filter, so they have to say what is there, not what is showing.
 */
export async function getCommissionTotals(
  ownerId: string,
  merchantId: string
): Promise<StatusTotal[]> {
  await assertOwnsMerchant(ownerId, merchantId);

  const grouped = await db.commission.groupBy({
    by: ["status", "currency"],
    where: { affiliate: { merchantId } },
    _sum: { amount: true },
    _count: { _all: true },
  });

  return COMMISSION_STATUSES.map((status) => {
    const forStatus = grouped.filter((g) => g.status === status);
    return {
      status,
      count: forStatus.reduce((sum, g) => sum + g._count._all, 0),
      amounts: forStatus
        .map((g) => ({
          currency: g.currency,
          total: (g._sum.amount ?? new Prisma.Decimal(0)).toFixed(2),
        }))
        .sort((a, b) => a.currency.localeCompare(b.currency)),
    };
  });
}

/** Everything the filter bar offers, drawn from what this Merchant actually has. */
export async function getCommissionFilterOptions(
  ownerId: string,
  merchantId: string
): Promise<{
  affiliates: { id: string; name: string | null; email: string }[];
  currencies: string[];
}> {
  await assertOwnsMerchant(ownerId, merchantId);

  const [affiliates, currencies] = await Promise.all([
    db.affiliate.findMany({
      where: { merchantId, commissions: { some: {} } },
      select: { id: true, name: true, email: true },
      orderBy: { email: "asc" },
    }),
    db.commission.groupBy({
      by: ["currency"],
      where: { affiliate: { merchantId } },
      orderBy: { currency: "asc" },
    }),
  ]);

  return { affiliates, currencies: currencies.map((c) => c.currency) };
}

/** One commission as a page showed it: its id and its amount as rendered, two decimals. */
export type ShownCommission = { id: string; amount: string };

/**
 * What the Owner typed when marking paid. The reference is shown to the
 * affiliate; the note is the Owner's alone.
 */
export type PayoutDetails = { reference?: string | null; note?: string | null };

/**
 * `alreadyPaid` is present only when some shown rows were already PAID, with
 * the latest time one of them was marked. Those are neither recorded again nor
 * counted as skipped, so without it a press from an older tab says nothing.
 */
export type MarkPaidResult =
  | { count: number; skipped: number; alreadyPaid?: { count: number; paidAt: Date | null } }
  | { error: string };

/** The refusal for bound input no page could have produced. */
const REFUSED = "That payout was not recorded. Reload the page and try again.";

/** Every amount a page renders is `Decimal.toFixed(2)` of a positive commission. */
const TWO_DECIMALS = /^\d+\.\d{2}$/;


/**
 * How old a page may be when it records a payout. Long enough to send the
 * money from a bank and come back. Past it, a refund that landed meanwhile
 * would be written back as paid at its full amount, so the payout is refused
 * and the page shown again with the refund.
 */
const MAX_PAGE_AGE_MS = 60 * 60 * 1000;
export const STALE_PAGE =
  "That payout was not recorded because the page was over an hour old. Check the amounts and mark them paid again.";

/** The voids a refund or a lost chargeback writes, as opposed to the Owner's own. */
const REFUND_VOID_REASONS: readonly string[] = ["refund", "chargeback"];

type PayoutRow = {
  status: CommissionStatus;
  amount: Prisma.Decimal;
  grossAmount: Prisma.Decimal | null;
  payableAt: Date;
  voidedAt: Date | null;
  voidReason: string | null;
  adjustsCommissionId: string | null;
  disputeOpenedAt: Date | null;
  paidAt: Date | null;
};

type Payout = "as stored" | "at shown amount" | "already paid" | "skip";

/**
 * What one shown commission becomes when Mark paid is pressed.
 *
 * The Owner pays outside Supaffi and then presses the button, so the figure
 * on screen is the figure that left their account, and a paid commission is
 * final. A refund that reached a shown row in the seconds between loading and
 * clicking therefore does not stop it being recorded at the amount shown.
 *
 * A partial refund leaves the row PAYABLE at an amount below the one shown. A
 * page only ever shows a figure above the stored one when the refund came
 * after rendering, because a reduction before rendering is what it would have
 * shown. A full refund or a lost chargeback voids the row with a `voidedAt`
 * later than the moment the page was rendered.
 *
 * Neither is ever recorded above what the commission was worth before any
 * refund, `grossAmount`, or `amount` on rows older than that column, so a
 * posted figure can never raise what a sale earned.
 *
 * A row the Owner voided, or a confirmed self referral voided, is skipped:
 * nobody paid it by mistake, the Owner chose not to. So is anything else that
 * is not payable, and any leftover adjustment row, since a refund after payout
 * is no longer recovered.
 *
 * A row already disputed when the page was rendered is skipped outright: it
 * was never offered for payment, so there is nothing for the Owner to have
 * already sent. A row a dispute reaches after the page was rendered is still
 * paid at the amount shown, because by then the Owner has already sent that
 * money outside Supaffi. That covers a row that was payable and is now held
 * pending by the dispute, so long as its Holding Period had already passed
 * when the page was rendered, and a row a refund or a lost chargeback voided
 * after the dispute opened, on the existing rule above. A row still pending
 * whose Holding Period had not yet passed when the page was rendered was never
 * payable, dispute or not, so it is skipped.
 */
function payoutFor(row: PayoutRow, shown: Prisma.Decimal, renderedAt: Date): Payout {
  if (row.status === "PAID") return "already paid";
  if (row.adjustsCommissionId !== null) return "skip";
  if (shown.gt(row.grossAmount ?? row.amount)) return "skip";

  if (row.disputeOpenedAt !== null && row.disputeOpenedAt.getTime() < renderedAt.getTime()) {
    return "skip";
  }

  if (row.status === "PAYABLE") {
    if (shown.eq(row.amount)) return "as stored";
    if (shown.gt(row.amount) && row.voidReason === "partial refund") return "at shown amount";
    return "skip";
  }

  if (
    row.status === "VOIDED" &&
    row.voidReason !== null &&
    REFUND_VOID_REASONS.includes(row.voidReason) &&
    row.voidedAt !== null &&
    row.voidedAt.getTime() >= renderedAt.getTime()
  ) {
    return "at shown amount";
  }

  if (
    row.disputeOpenedAt !== null &&
    row.status === "PENDING" &&
    row.payableAt.getTime() <= renderedAt.getTime() &&
    shown.gte(row.amount)
  ) {
    return "at shown amount";
  }

  return "skip";
}

/**
 * Mark exactly the commissions the Owner saw paid, at the amounts they saw.
 *
 * Bound to the rows a page rendered, never to a re-query at write time: a
 * commission crossing its Holding Period between render and click would
 * otherwise be swept into a payout nobody decided to make. New sales that land
 * meanwhile stay unpaid.
 *
 * Refuses only what is not a payout: nothing selected, rows spanning more than
 * one affiliate or currency, and bound input no page could have produced. Rows
 * that are no longer payable for a reason the Owner chose are skipped and
 * counted, so the page can say so, and so is a row an open dispute already
 * held before the page was rendered; see `payoutFor`.
 *
 * What it records becomes one Payout, with how the affiliate asked to be paid
 * at that moment and the Owner's reference and note.
 */
export async function markCommissionsPaid(
  ownerId: string,
  merchantId: string,
  shown: ShownCommission[],
  renderedAt: string,
  details: PayoutDetails = {}
): Promise<MarkPaidResult> {
  await assertOwnsMerchant(ownerId, merchantId);

  const reference = cleanText(details.reference, MAX_REFERENCE);
  const note = cleanText(details.note, MAX_NOTE);
  if (reference === undefined || note === undefined) return { error: REFUSED };

  if (!Array.isArray(shown) || shown.length === 0) {
    return { error: "Nothing selected" };
  }
  // No page renders anywhere near this many rows in one payout; a request
  // this large is not a payout a page produced.
  if (shown.length > MAX_SHOWN) {
    return { error: REFUSED };
  }

  // Bound arguments are values the browser posts, so their shape is checked
  // rather than trusted: a page names every id once, at a positive two-decimal
  // amount, and was rendered no later than now.
  const amounts = new Map<string, Prisma.Decimal>();
  for (const entry of shown) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof entry.id !== "string" ||
      entry.id.length === 0 ||
      typeof entry.amount !== "string" ||
      !TWO_DECIMALS.test(entry.amount) ||
      amounts.has(entry.id)
    ) {
      return { error: REFUSED };
    }
    const amount = new Prisma.Decimal(entry.amount);
    if (amount.lte(0)) return { error: REFUSED };
    amounts.set(entry.id, amount);
  }
  const loadedAt = typeof renderedAt === "string" ? new Date(renderedAt) : new Date(NaN);
  if (Number.isNaN(loadedAt.getTime()) || loadedAt.getTime() > Date.now()) {
    return { error: REFUSED };
  }
  if (Date.now() - loadedAt.getTime() > MAX_PAGE_AGE_MS) {
    return { error: STALE_PAGE };
  }

  const ids = [...amounts.keys()];
  const paidAt = new Date();

  return db.$transaction(async (tx): Promise<MarkPaidResult> => {
    // Locks the shown rows for the length of the payout, in id order so two
    // overlapping presses cannot deadlock. A refund, a void or a self referral
    // confirmation on one of them waits for this to commit, then finds the row
    // PAID and leaves it alone, so what is decided below is what stays written.
    // Scoped to this merchant's affiliates, so a foreign id never locks
    // another merchant's row before the ownership check below refuses it.
    await tx.$queryRaw`SELECT id FROM "Commission" WHERE id IN (${Prisma.join(ids)}) AND "affiliateId" IN (SELECT id FROM "Affiliate" WHERE "merchantId" = ${merchantId}) ORDER BY id FOR UPDATE`;

    const rows = await tx.commission.findMany({
      where: { id: { in: ids }, affiliate: { merchantId } },
      select: {
        id: true,
        affiliateId: true,
        currency: true,
        status: true,
        amount: true,
        grossAmount: true,
        payableAt: true,
        voidedAt: true,
        voidReason: true,
        adjustsCommissionId: true,
        disputeOpenedAt: true,
        paidAt: true,
      },
    });
    // An id this product does not have was not on its page.
    if (rows.length !== ids.length) return { error: REFUSED };

    if (new Set(rows.map((row) => row.affiliateId)).size > 1 || new Set(rows.map((row) => row.currency)).size > 1) {
      return { error: "Select commissions for one affiliate in one currency." };
    }

    const asStored: string[] = [];
    const atShownAmount: { id: string; amount: Prisma.Decimal; ceiling: Prisma.Decimal }[] = [];
    let skipped = 0;
    let alreadyPaid = 0;
    let alreadyPaidAt: Date | null = null;
    for (const row of rows) {
      const amount = amounts.get(row.id)!;
      const payout = payoutFor(row, amount, loadedAt);
      if (payout === "as stored") asStored.push(row.id);
      else if (payout === "at shown amount") atShownAmount.push({ id: row.id, amount, ceiling: row.grossAmount ?? row.amount });
      else if (payout === "skip") skipped += 1;
      else if (payout === "already paid") {
        alreadyPaid += 1;
        if (row.paidAt && (!alreadyPaidAt || row.paidAt > alreadyPaidAt)) alreadyPaidAt = row.paidAt;
      }
    }

    const stored = new Set(asStored);
    const paid = [
      ...rows.filter((row) => stored.has(row.id)).map((row) => row.amount),
      ...atShownAmount.map((row) => row.amount),
    ];
    const total = paid.reduce((sum, amount) => sum.add(amount), new Prisma.Decimal(0));
    let payoutId: string | null = null;
    if (paid.length > 0) {
      const affiliate = await tx.affiliate.findUniqueOrThrow({
        where: { id: rows[0].affiliateId },
        select: { payoutDetails: true },
      });
      const payout = await tx.payout.create({
        data: {
          merchantId,
          affiliateId: rows[0].affiliateId,
          currency: rows[0].currency,
          amount: total,
          paidAt,
          method: affiliate.payoutDetails?.trim() ? parsePayoutDetails(affiliate.payoutDetails).method : null,
          reference,
          note,
        },
        select: { id: true },
      });
      payoutId = payout.id;
    }

    // One write for the usual case, so a payout of many rows stays well inside
    // the transaction's time limit.
    if (asStored.length > 0) {
      await tx.commission.updateMany({
        where: { id: { in: asStored } },
        data: { status: "PAID", paidAt, payoutId },
      });
    }
    // The few a refund reached in between are written one by one, each at its
    // shown amount. The row is paid, so it no longer reads as voided, and it
    // says it was reduced only if what was paid is still below the gross.
    for (const row of atShownAmount) {
      await tx.commission.update({
        where: { id: row.id },
        data: {
          status: "PAID",
          paidAt,
          payoutId,
          amount: row.amount,
          voidedAt: null,
          voidReason: row.amount.lt(row.ceiling) ? "partial refund" : null,
        },
      });
    }

    if (paid.length > 0) {
      await notifyPaid(tx, {
        affiliateId: rows[0].affiliateId,
        paidAt,
        total: total.toString(),
        currency: rows[0].currency,
      });
    }

    return {
      count: asStored.length + atShownAmount.length,
      skipped,
      ...(alreadyPaid > 0 && { alreadyPaid: { count: alreadyPaid, paidAt: alreadyPaidAt } }),
    };
  });
}

/**
 * A typed reference or note, trimmed, with an empty one stored as null.
 * Undefined for input no form could have sent: not a string, or past the
 * field's limit.
 */
function cleanText(value: unknown, max: number): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length > max) return undefined;
  return trimmed || null;
}

export type BatchResult = {
  /** Payouts recorded. */
  payouts: number;
  /** Rows skipped across every payout, as `markCommissionsPaid` counts them. */
  skipped: number;
  /** Rows an earlier press had already recorded, across every payout. */
  alreadyPaid: number;
  /** The latest time one of those was marked paid. */
  alreadyPaidAt: Date | null;
  /** The first refusal, when any payout in the batch was refused. */
  error: string | null;
};

/**
 * Several payouts at once, from the rows the Owner ticked: each is one
 * affiliate and one currency as the page showed it, recorded on its own by
 * `markCommissionsPaid` with the same reference and note. A refused one does
 * not stop the rest, since each is a transfer the Owner already made.
 */
export async function markPayoutsPaid(
  ownerId: string,
  merchantId: string,
  batch: ShownCommission[][],
  renderedAt: string,
  details: PayoutDetails = {}
): Promise<BatchResult> {
  const result: BatchResult = { payouts: 0, skipped: 0, alreadyPaid: 0, alreadyPaidAt: null, error: null };
  if (!Array.isArray(batch) || batch.length === 0) return { ...result, error: "Nothing selected" };
  // One press never binds more commissions than one payout may, so a large
  // selection is refused whole rather than recorded partway.
  if (batch.some((shown) => !Array.isArray(shown)) || batch.reduce((n, shown) => n + shown.length, 0) > MAX_SHOWN) {
    return { ...result, error: REFUSED };
  }

  for (const shown of batch) {
    const outcome = await markCommissionsPaid(ownerId, merchantId, shown, renderedAt, details);
    if ("error" in outcome) {
      result.error ??= outcome.error;
      continue;
    }
    if (outcome.count > 0) result.payouts += 1;
    result.skipped += outcome.skipped;
    result.alreadyPaid += outcome.alreadyPaid?.count ?? 0;
    const at = outcome.alreadyPaid?.paidAt;
    if (at && (!result.alreadyPaidAt || at > result.alreadyPaidAt)) result.alreadyPaidAt = at;
  }
  return result;
}

/**
 * Confirm that a referral was the affiliate referring themselves, from any of
 * its commissions.
 *
 * Any status is accepted, because a self referral the checks missed is often
 * spotted after its row was voided by hand, refunded, or paid. The row pressed
 * on is only the way in: the decision is about its click. Every unpaid
 * commission on the click is voided, paid ones stay paid because a paid
 * commission is final, and the click is marked so nothing it brings later
 * earns.
 *
 * Pressing it again, or on another row of a referral already confirmed, does
 * nothing new and does not throw: the first confirmation's date is kept.
 *
 * An adjustment row is refused. It records a refund on a sale, not a referral
 * the Owner is judging.
 */
export async function confirmCommissionFraud(
  ownerId: string,
  merchantId: string,
  commissionId: string
): Promise<void> {
  await assertOwnsMerchant(ownerId, merchantId);

  const existing = await db.commission.findFirst({
    where: { id: commissionId, adjustsCommissionId: null, affiliate: { merchantId } },
    select: { clickId: true },
  });
  if (!existing) {
    throw new Error("Commission not found, or a refund adjustment");
  }

  const now = new Date();
  const confirmed = { status: "VOIDED" as const, voidedAt: now, voidReason: "confirmed self-referral" };
  await db.$transaction(async (tx) => {
    // The click first. The worker holds it for share while it checks it and
    // writes a commission, so either that row is committed before the void
    // below reads the click's rows, or the worker waits and then finds the
    // click confirmed. Without it a renewal written in between earned.
    await tx.$queryRaw`SELECT id FROM "Click" WHERE id = ${existing.clickId} FOR UPDATE`;

    // Locked in id order next, matching Mark paid, so the two can never wait
    // on each other's rows in opposite order: a renewal of this click held by
    // a payout in another tab is waited for here rather than deadlocked.
    await tx.$queryRaw`SELECT id FROM "Commission" WHERE "clickId" = ${existing.clickId} AND "adjustsCommissionId" IS NULL AND status IN ('PENDING', 'PAYABLE', 'FLAGGED') ORDER BY id FOR UPDATE`;

    // The referral was the self referral, not only this one payment, so
    // nothing it earned that has not been paid out yet stands. Only unpaid
    // statuses are written, so a row a refund or the Owner already voided
    // keeps its own reason, and paid commissions stay paid. Adjustment rows
    // are left out, they are not commissions this referral earned.
    await tx.commission.updateMany({
      where: {
        clickId: existing.clickId,
        adjustsCommissionId: null,
        status: { in: ["PENDING", "PAYABLE", "FLAGGED"] },
      },
      data: confirmed,
    });

    // Voiding rows alone left the referral earning: the next renewal created
    // a fresh commission. Marking the click stops every later payment it
    // brings. The first confirmation's date is kept.
    await tx.click.updateMany({
      where: { id: existing.clickId, fraudConfirmedAt: null },
      data: { fraudConfirmedAt: now },
    });
  });
}

// The reasons the worker and `confirmCommissionFraud` write verbatim, never
// typed by an Owner. Compared case-insensitively: an Owner typing the same
// words is still the Owner's own decision, not the automatic void those
// literals otherwise mean to `payoutFor` and `voidReasonText`.
const SYSTEM_VOID_REASONS: readonly string[] = [
  "refund",
  "chargeback",
  "partial refund",
  "confirmed self-referral",
  "refund after payout",
];

/**
 * Cancel a commission the Owner has decided not to pay, with a reason.
 *
 * PAID is terminal: a paid commission is final, whether the Owner or a later
 * refund would change it. Voiding twice is refused for the same reason it is
 * refused elsewhere, so a double submit cannot overwrite the reason the first
 * one recorded.
 *
 * An adjustment row is refused outright. None are written any more, and the
 * few an older version left unpaid are voided by a migration.
 *
 * A typed reason that happens to match one of the worker's own words is
 * suffixed before it is stored. Without that, `payoutFor` reads an Owner's
 * void of "refund" as the refund void a stale Mark paid is allowed to record
 * over, which would silently overturn the Owner's decision.
 */
export async function voidCommission(
  ownerId: string,
  merchantId: string,
  commissionId: string,
  reason: string
): Promise<void> {
  await assertOwnsMerchant(ownerId, merchantId);

  const existing = await db.commission.findFirst({
    where: {
      id: commissionId,
      status: { in: ["PENDING", "PAYABLE", "FLAGGED"] },
      adjustsCommissionId: null,
      affiliate: { merchantId },
    },
    select: { id: true },
  });
  if (!existing) {
    throw new Error("Commission not found, or already paid, voided, or a refund adjustment");
  }

  const stored = SYSTEM_VOID_REASONS.includes(reason.trim().toLowerCase())
    ? `${reason} (by owner)`
    : reason;

  // Conditional on the same statuses as the read, so a commission paid out
  // in the moment between the two is refused rather than voided after the
  // money left.
  const { count } = await db.commission.updateMany({
    where: { id: commissionId, status: { in: ["PENDING", "PAYABLE", "FLAGGED"] } },
    data: { status: "VOIDED", voidedAt: new Date(), voidReason: stored },
  });
  if (count === 0) {
    throw new Error("Commission not found, or already paid, voided, or a refund adjustment");
  }
}

export async function dismissCommissionFlag(
  ownerId: string,
  merchantId: string,
  commissionId: string
): Promise<void> {
  await assertOwnsMerchant(ownerId, merchantId);

  const existing = await db.commission.findFirst({
    where: { id: commissionId, status: "FLAGGED", affiliate: { merchantId } },
    select: { id: true },
  });
  if (!existing) {
    throw new Error("Flagged commission not found");
  }

  // Straight to PAYABLE only when the Holding Period is over and no dispute
  // holds the commission. Both conditions sit in the write rather than in a
  // read before it, so a dispute that opens in between leaves the row PENDING.
  // Still FLAGGED at write time in both writes, so a commission a refund voided
  // in between is not brought back to life.
  const payable = await db.commission.updateMany({
    where: { id: commissionId, status: "FLAGGED", disputeOpenedAt: null, payableAt: { lte: new Date() } },
    data: { status: "PAYABLE", flagReason: null },
  });
  if (payable.count > 0) return;

  const { count } = await db.commission.updateMany({
    where: { id: commissionId, status: "FLAGGED" },
    data: { status: "PENDING", flagReason: null },
  });
  if (count === 0) {
    throw new Error("Flagged commission not found");
  }
}
