import { db } from "@/lib/db";
import { assertOwnsMerchant } from "@/lib/ownership";
import { VISITOR_CLICK } from "@/lib/referral";
import { Prisma } from "@prisma/client";
import { MAX_SHOWN } from "@/lib/payoutLimits";
import { OFFERABLE, payableShortfalls, shortfallKey, type Shortfall } from "@/lib/payoutMinimum";

/**
 * Every aggregate the dashboard cards read.
 *
 * One file because they all share the same two problems: a date window that
 * has to be zero-filled so a chart cannot draw holes as if they were data, and
 * money that is bucketed per currency because Supaffi never converts (see
 * CONTEXT.md).
 *
 * Every function here is Owner-scoped in its own query rather than trusting
 * the route that called it, same rule as merchant.ts and commission.ts.
 */

export type DayPoint = {
  /**
   * Start of the bucket, in UTC. A calendar day as YYYY-MM-DD, an hour as a
   * full ISO stamp, a month as its first day. The chart reads the bucket
   * from `ProductMetrics.bucket`, not from the shape of this string.
   */
  date: string;
  clicks: number;
  conversions: number;
  /**
   * Chart-only sum of sale amounts. It adds across currencies on purpose,
   * because a bar chart needs one number per day, so it must never be shown
   * as money anywhere. The labelled total is `ProductMetrics.revenue`, which
   * stays bucketed per currency.
   */
  revenue: number;
  signups: number;
  /**
   * Money in the bucket, per currency, in major units.
   *
   * `gross` is what customers paid for the Owner, and what the Affiliate
   * earned for the Affiliate. `commission` is what the Owner owes on it, and
   * is what lets one bar show both the sale and its cost.
   *
   * Kept per currency and never added across them: Supaffi does not convert,
   * so a total spanning two currencies is not a number. The chart draws one
   * currency, named in `chartCurrency`, and the tooltip lists the rest.
   */
  amounts: Record<string, Amounts>;
};
export type CurrencyTotal = { currency: string; total: string };
export type Amounts = { gross: number; commission: number; sales: number };

/**
 * The windows the dashboards offer, and how finely each one is cut. Hours
 * for a single day, days for anything up to a month, months beyond that.
 * "all" starts where the product does and picks days or months by how long
 * that has been.
 */
export type ChartRange =
  | "today"
  | "yesterday"
  | "this-week"
  | "7d"
  | "this-month"
  | "30d"
  | "12m"
  | "all";
export type Bucket = "hour" | "day" | "month";

export const CHART_RANGES: { id: ChartRange; label: string }[] = [
  { id: "today", label: "Today" },
  { id: "yesterday", label: "Yesterday" },
  { id: "this-week", label: "This week" },
  { id: "7d", label: "Last 7 days" },
  { id: "this-month", label: "This month" },
  { id: "30d", label: "Last 30 days" },
  { id: "12m", label: "Last 12 months" },
  { id: "all", label: "All time" },
];

export const DEFAULT_RANGE: ChartRange = "30d";

export function isChartRange(value: unknown): value is ChartRange {
  return CHART_RANGES.some((r) => r.id === value);
}

/** The range a page was asked for, or the default when the URL says nothing usable. */
export function rangeFromQuery(value: string | string[] | undefined): ChartRange {
  return isChartRange(value) ? value : DEFAULT_RANGE;
}

/** The label a header prints for the window, e.g. "Last 30 days". */
export function rangeLabel(range: ChartRange): string {
  return CHART_RANGES.find((r) => r.id === range)!.label;
}

export type Window = { since: Date; until: Date; bucket: Bucket };

/**
 * A window in UTC, from a range name. `startedAt` is where "all" begins:
 * the product's or the affiliate's own creation. Everything ends at `now`,
 * so today's chart stops at the current hour rather than drawing empty
 * hours that have not happened.
 */
export function resolveRange(range: ChartRange | number, now: Date, startedAt: Date): Window {
  const day = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const today = day(now);
  const daysAgo = (n: number) => new Date(today.getTime() - n * 86_400_000);
  if (typeof range === "number") {
    return { since: daysAgo(range - 1), until: now, bucket: "day" };
  }
  switch (range) {
    case "today":
      return { since: today, until: now, bucket: "hour" };
    case "yesterday": {
      const start = daysAgo(1);
      return { since: start, until: new Date(today.getTime() - 1), bucket: "hour" };
    }
    case "this-week": {
      // Monday, as the week starts everywhere Supaffi is likely to be run.
      const offset = (today.getUTCDay() + 6) % 7;
      return { since: daysAgo(offset), until: now, bucket: "day" };
    }
    case "7d":
      return { since: daysAgo(6), until: now, bucket: "day" };
    case "this-month":
      return { since: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), until: now, bucket: "day" };
    case "30d":
      return { since: daysAgo(29), until: now, bucket: "day" };
    case "12m":
      return {
        since: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1)),
        until: now,
        bucket: "month",
      };
    case "all": {
      const start = day(startedAt < now ? startedAt : now);
      const span = (today.getTime() - start.getTime()) / 86_400_000;
      // Under two months of history is still a story in days. Beyond that,
      // sixty-plus daily bars in a card read as noise, so it turns to months.
      return span < 60
        ? { since: start, until: now, bucket: "day" }
        : { since: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)), until: now, bucket: "month" };
    }
  }
}

/**
 * What this window compares with, so a figure can say how it did. Null for
 * "all time", which has nothing before it.
 *
 * A range that runs from the start of a day, week or month up to now compares
 * with the same stretch of the one before: today until 10:00 against
 * yesterday until 10:00, not against yesterday's last ten hours. Every other
 * range compares with the window of the same length just before it.
 */
export function previousWindow(window: Window, range: ChartRange | number): Window | null {
  if (range === "all") return null;
  if (range === "today" || range === "this-week") {
    const shift = (range === "today" ? 1 : 7) * 86_400_000;
    return {
      since: new Date(window.since.getTime() - shift),
      until: new Date(window.until.getTime() - shift),
      bucket: window.bucket,
    };
  }
  if (range === "this-month") {
    const since = new Date(Date.UTC(window.since.getUTCFullYear(), window.since.getUTCMonth() - 1, 1));
    // As far into last month as this one has run, or all of it when last
    // month was shorter: 31 March compares with the whole of February.
    const until = Math.min(since.getTime() + (window.until.getTime() - window.since.getTime()), window.since.getTime() - 1);
    return { since, until: new Date(until), bucket: window.bucket };
  }
  if (window.bucket === "month") {
    const months = (window.until.getUTCFullYear() - window.since.getUTCFullYear()) * 12
      + (window.until.getUTCMonth() - window.since.getUTCMonth()) + 1;
    const since = new Date(Date.UTC(window.since.getUTCFullYear(), window.since.getUTCMonth() - months, 1));
    return { since, until: new Date(window.since.getTime() - 1), bucket: "month" };
  }
  const length = window.until.getTime() - window.since.getTime();
  return { since: new Date(window.since.getTime() - length - 1), until: new Date(window.since.getTime() - 1), bucket: window.bucket };
}

/** What a window added up to: the figures a tile prints and compares. */
export type Period = {
  clicks: number;
  conversions: number;
  amounts: Record<string, Amounts>;
};

export function sumAmounts(series: DayPoint[]): Record<string, Amounts> {
  const out: Record<string, Amounts> = {};
  for (const point of series) {
    for (const [currency, value] of Object.entries(point.amounts)) {
      const entry = out[currency] ?? { gross: 0, commission: 0, sales: 0 };
      out[currency] = {
        gross: Math.round((entry.gross + value.gross) * 100) / 100,
        commission: Math.round((entry.commission + value.commission) * 100) / 100,
        sales: entry.sales + value.sales,
      };
    }
  }
  return out;
}

/**
 * Change from one period to the next, as a share of the earlier one. Null
 * when there is nothing earlier to compare against, or the earlier figure
 * was zero or below. Growth from nothing is not a percentage, and dividing by
 * a negative would flip the sign.
 */
export function change(current: number, previous: number | null | undefined): number | null {
  if (previous === null || previous === undefined || previous <= 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

/**
 * The Earned tile's trend line for one currency, one figure per bucket.
 *
 * Clamped at zero, the same way the main chart draws no bar for a bucket that
 * came to nothing or less, so an empty bucket always sits on the baseline.
 */
export function earnedTrend(series: DayPoint[], currency: string): number[] {
  return series.map((point) => Math.max(0, point.amounts[currency]?.gross ?? 0));
}

/** The key a moment falls under, for the bucket in use. */
export function bucketKey(date: Date, bucket: Bucket): string {
  const iso = date.toISOString();
  if (bucket === "hour") return `${iso.slice(0, 13)}:00:00.000Z`;
  if (bucket === "day") return iso.slice(0, 10);
  return `${iso.slice(0, 7)}-01`;
}

function nextBucket(date: Date, bucket: Bucket): Date {
  const next = new Date(date);
  if (bucket === "hour") next.setUTCHours(next.getUTCHours() + 1);
  else if (bucket === "day") next.setUTCDate(next.getUTCDate() + 1);
  else next.setUTCMonth(next.getUTCMonth() + 1);
  return next;
}

/**
 * Every bucket in the window, in order, with zeros where nothing happened.
 *
 * Built from a pre-seeded map rather than from the rows, because a chart drawn
 * straight from grouped rows silently closes its gaps and turns three quiet
 * days into one steep line.
 */
function emptySeries(window: Window): Map<string, DayPoint> {
  const series = new Map<string, DayPoint>();
  let cursor = new Date(bucketKey(window.since, window.bucket));
  while (cursor <= window.until) {
    const key = bucketKey(cursor, window.bucket);
    series.set(key, { date: key, clicks: 0, conversions: 0, revenue: 0, signups: 0, amounts: {} });
    cursor = nextBucket(cursor, window.bucket);
  }
  return series;
}

/** Adds one sale's money to a bucket. */
function addAmount(point: DayPoint, currency: string, gross: number, commission: number): void {
  const entry = point.amounts[currency] ?? { gross: 0, commission: 0, sales: 0 };
  point.amounts[currency] = {
    gross: Math.round((entry.gross + gross) * 100) / 100,
    commission: Math.round((entry.commission + commission) * 100) / 100,
    sales: entry.sales + 1,
  };
}

/**
 * The currencies in the window, the one a chart should open on first.
 *
 * Ranked by how many sales were made in each, never by the total. A total
 * ranks by the size of the unit: one sale of 8,000 rupees outranks fifty of
 * 100 dollars, and the chart would open on the currency the merchant barely
 * trades in, with every dollar day a stub beside it. Counting sales asks the
 * question that was meant: which currency is this business actually in.
 *
 * Empty when nothing was sold, which is a chart of clicks and no bars.
 */
export function currenciesByUse(series: DayPoint[]): string[] {
  const sales = new Map<string, number>();
  for (const point of series) {
    for (const [currency, amounts] of Object.entries(point.amounts)) {
      sales.set(currency, (sales.get(currency) ?? 0) + amounts.sales);
    }
  }
  return [...sales.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([currency]) => currency);
}

/** The one to open on, or null when nothing has sold. */
export function pickCurrency(present: string[], requested: string | undefined): string | null {
  if (requested && present.includes(requested)) return requested;
  return present[0] ?? null;
}

function totalsByCurrency(
  rows: { currency: string; _sum: { amount: Prisma.Decimal | null } }[]
): CurrencyTotal[] {
  return rows
    .map((row) => ({
      currency: row.currency,
      total: (row._sum.amount ?? new Prisma.Decimal(0)).toFixed(2),
    }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
}

/**
 * What "owed" means, on every screen that says it: money earned and not yet
 * handed over. Flagged commissions are in it, because they are still owed until
 * the Owner voids them; the flagged count is shown on its own where it matters.
 */
export const OWED_STATUSES = ["PENDING", "PAYABLE", "FLAGGED"] as const;

/**
 * Money still to hand over per currency, for a whole product or for one
 * affiliate. Owed by default; pass `["PAYABLE"]` for what can be paid today.
 *
 * A plain sum. A paid commission is final and a refund after payout writes
 * nothing, so every row in these statuses is money the Owner still sends.
 */
async function owedTotals(
  scope: { merchantId: string } | { affiliateId: string },
  statuses: readonly (typeof OWED_STATUSES)[number][] = OWED_STATUSES
): Promise<CurrencyTotal[]> {
  const where: Prisma.CommissionWhereInput =
    "merchantId" in scope
      ? { affiliate: { merchantId: scope.merchantId } }
      : { affiliateId: scope.affiliateId };

  const rows = await db.commission.groupBy({
    by: ["currency"],
    where: { ...where, status: { in: [...statuses] }, adjustsCommissionId: null, amount: { gt: 0 } },
    _sum: { amount: true },
  });
  return totalsByCurrency(rows);
}

export type ProductMetrics = {
  clicks: number;
  conversions: number;
  /** Percent with one decimal. Zero, never NaN, when nothing has been clicked. */
  conversionRate: number;
  /** Pending, payable and flagged money still to hand over. See `owedTotals`. */
  owed: CurrencyTotal[];
  paid: CurrencyTotal[];
  /** What customers paid on attributed sales in the window, by currency. Unknown for commissions older than the column. */
  revenue: CurrencyTotal[];
  /** Affiliates who joined in the window. */
  signups: number;
  /** Commissions held back for review, all time. Drives the Owner's to-do list. */
  flagged: number;
  series: DayPoint[];
  /** How finely `series` is cut, so the chart labels it right. */
  bucket: Bucket;
  /** Every currency sold in, most sales first. Empty when nothing sold. */
  currencies: string[];
  /** The window's own figures, and the window before it. */
  current: Period;
  previous: Period | null;
};

/**
 * Clicks and money in a window, without the day-by-day shape.
 *
 * Sales only: a void earned nothing, and an adjustment row is not a sale. For
 * the Owner the money is what customers paid; for the Affiliate it is what
 * they earned.
 */
async function periodFor(where: { merchantId?: string; affiliateId?: string }, window: Window): Promise<Period> {
  const scope = where.merchantId ? { affiliate: { merchantId: where.merchantId } } : { affiliateId: where.affiliateId };
  const [clicks, rows] = await Promise.all([
    db.click.count({ where: { ...scope, ...VISITOR_CLICK, createdAt: { gte: window.since, lte: window.until } } }),
    db.commission.findMany({
      where: {
        ...scope,
        createdAt: { gte: window.since, lte: window.until },
        status: { not: "VOIDED" },
        adjustsCommissionId: null,
      },
      select: { saleAmount: true, amount: true, currency: true },
    }),
  ]);
  const amounts: Record<string, Amounts> = {};
  for (const row of rows) {
    const entry = amounts[row.currency] ?? { gross: 0, commission: 0, sales: 0 };
    const commission = row.amount.toNumber();
    // For the affiliate the money is what they earned, on both sides.
    const gross = where.merchantId ? Number(row.saleAmount ?? 0) : commission;
    amounts[row.currency] = {
      gross: Math.round((entry.gross + gross) * 100) / 100,
      commission: Math.round((entry.commission + commission) * 100) / 100,
      sales: entry.sales + 1,
    };
  }
  return { clicks, conversions: rows.length, amounts };
}

export async function getProductMetrics(
  ownerId: string,
  merchantId: string,
  range: ChartRange | number = DEFAULT_RANGE
): Promise<ProductMetrics> {
  const merchant = await db.merchant.findFirst({
    where: { id: merchantId, ownerId },
    select: { createdAt: true },
  });
  if (!merchant) throw new Error("Merchant not found");

  const window = resolveRange(range, new Date(), merchant.createdAt);
  const since = window.since;
  const before = previousWindow(window, range);

  const [clickRows, commissionRows, owed, paidRows, revenueRows, signupRows, flagged, previous] =
    await Promise.all([
      db.click.findMany({
        where: { affiliate: { merchantId }, ...VISITOR_CLICK, createdAt: { gte: since, lte: window.until } },
        select: { createdAt: true },
      }),
      db.commission.findMany({
        where: {
          affiliate: { merchantId },
          createdAt: { gte: since, lte: window.until },
          // A void is a refund or a caught self referral: it brought in
          // nothing and costs nothing. An adjustment is the negative row
          // that corrects another sale, not a sale of its own. Counting
          // either put a bar on the chart with no money in it.
          status: { not: "VOIDED" },
          adjustsCommissionId: null,
        },
        select: { createdAt: true, saleAmount: true, amount: true, currency: true },
      }),
      owedTotals({ merchantId }),
      db.commission.groupBy({
        by: ["currency"],
        where: { affiliate: { merchantId }, status: "PAID" },
        _sum: { amount: true },
      }),
      db.commission.groupBy({
        by: ["currency"],
        where: {
          affiliate: { merchantId },
          createdAt: { gte: since, lte: window.until },
          saleAmount: { not: null },
          status: { not: "VOIDED" },
          adjustsCommissionId: null,
        },
        _sum: { saleAmount: true },
      }),
      db.affiliate.findMany({
        where: { merchantId, status: "ACTIVE", createdAt: { gte: since, lte: window.until } },
        select: { createdAt: true },
      }),
      // Not windowed: a flagged commission stays the Owner's problem however
      // long it has sat there.
      db.commission.count({ where: { affiliate: { merchantId }, status: "FLAGGED" } }),
      before ? periodFor({ merchantId }, before) : Promise.resolve(null),
    ]);

  const series = emptySeries(window);
  const key = (d: Date) => bucketKey(d, window.bucket);
  for (const click of clickRows) {
    const point = series.get(key(click.createdAt));
    if (point) point.clicks += 1;
  }
  for (const commission of commissionRows) {
    const point = series.get(key(commission.createdAt));
    if (!point) continue;
    point.conversions += 1;
    point.revenue += Number(commission.saleAmount ?? 0);
    addAmount(
      point,
      commission.currency,
      Number(commission.saleAmount ?? 0),
      commission.amount.toNumber()
    );
  }
  for (const affiliate of signupRows) {
    const point = series.get(key(affiliate.createdAt));
    if (point) point.signups += 1;
  }

  const clicks = clickRows.length;
  const conversions = commissionRows.length;

  return {
    clicks,
    conversions,
    conversionRate: clicks === 0 ? 0 : Math.round((conversions / clicks) * 1000) / 10,
    owed,
    paid: totalsByCurrency(paidRows),
    revenue: totalsByCurrency(
      revenueRows.map((row) => ({ currency: row.currency, _sum: { amount: row._sum.saleAmount } }))
    ),
    signups: signupRows.length,
    flagged,
    series: [...series.values()],
    bucket: window.bucket,
    currencies: currenciesByUse([...series.values()]),
    current: { clicks, conversions, amounts: sumAmounts([...series.values()]) },
    previous,
  };
}

/**
 * Daily points rolled up into weekly totals, oldest first.
 *
 * A card at rail width cannot read 84 individual bars, so a day-level series
 * gets bucketed before it reaches a chart. Two things are deliberate, not
 * accidental:
 *
 * - When `daily.length` is not a multiple of 7, the last bucket is whatever
 *   is left over (fewer than 7 days), not dropped and not folded into the
 *   previous week. A partial week still happened; silently discarding it or
 *   merging its total into a neighbour would misreport that neighbour's
 *   volume.
 * - A week made entirely of zero-filled days still produces its own zero
 *   bucket rather than being omitted. `emptySeries` zero-fills for exactly
 *   this reason: a chart that skips quiet days lies about the shape.
 */
export function toWeeks(daily: DayPoint[]): DayPoint[] {
  const weeks: DayPoint[] = [];
  for (let i = 0; i < daily.length; i += 7) {
    const chunk = daily.slice(i, i + 7);
    weeks.push({
      date: chunk[0].date,
      clicks: chunk.reduce((sum, d) => sum + d.clicks, 0),
      conversions: chunk.reduce((sum, d) => sum + d.conversions, 0),
      revenue: chunk.reduce((sum, d) => sum + d.revenue, 0),
      signups: chunk.reduce((sum, d) => sum + d.signups, 0),
      amounts: chunk.reduce<Record<string, Amounts>>((acc, d) => {
        for (const [currency, amounts] of Object.entries(d.amounts)) {
          const entry = acc[currency] ?? { gross: 0, commission: 0, sales: 0 };
          acc[currency] = {
            gross: Math.round((entry.gross + amounts.gross) * 100) / 100,
            commission: Math.round((entry.commission + amounts.commission) * 100) / 100,
            sales: entry.sales + amounts.sales,
          };
        }
        return acc;
      }, {}),
    });
  }
  return weeks;
}

export type TopAffiliate = {
  id: string;
  name: string | null;
  email: string;
  clicks: number;
  earned: CurrencyTotal[];
  /**
   * Sales behind `earned`. Refund adjustments are negative rows pointing at
   * the commission they correct, so counting every commission row would read
   * one refunded sale as two sales.
   */
  sales: number;
};

export async function getTopAffiliates(
  ownerId: string,
  merchantId: string,
  limit = 5,
  window?: Window
): Promise<TopAffiliate[]> {
  await assertOwnsMerchant(ownerId, merchantId);

  // Within the window the page is showing, when it has one, so the list
  // and the chart beside it answer the same question.
  const inWindow = window ? { createdAt: { gte: window.since, lte: window.until } } : {};

  // Ranked by money earned, not by clicks. Clicks are effort; this list is
  // about who is actually working. An unpaid adjustment row an older version
  // left behind counts nowhere; a paid one is history and stays in, same rule
  // as every other paid or earned figure.
  const earned = await db.commission.groupBy({
    by: ["affiliateId", "currency"],
    where: {
      affiliate: { merchantId },
      status: { notIn: ["VOIDED"] },
      OR: [{ status: "PAID" }, { adjustsCommissionId: null }],
      ...inWindow,
    },
    _sum: { amount: true },
  });
  if (earned.length === 0) return [];

  const byAffiliate = new Map<string, { total: number; earned: CurrencyTotal[] }>();
  for (const row of earned) {
    const amount = row._sum.amount ?? new Prisma.Decimal(0);
    const existing = byAffiliate.get(row.affiliateId) ?? { total: 0, earned: [] };
    existing.total += amount.toNumber();
    existing.earned.push({ currency: row.currency, total: amount.toFixed(2) });
    byAffiliate.set(row.affiliateId, existing);
  }

  const ranked = [...byAffiliate.entries()]
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, limit);

  const rankedIds = ranked.map(([id]) => id);
  const [affiliates, clicks, sales] = await Promise.all([
    db.affiliate.findMany({
      where: { id: { in: rankedIds } },
      select: { id: true, name: true, email: true },
    }),
    db.click.groupBy({
      by: ["affiliateId"],
      where: { affiliateId: { in: rankedIds }, ...VISITOR_CLICK, ...inWindow },
      _count: { _all: true },
    }),
    // Same scope as `earned`, minus the rows that are not a sale: adjustment
    // rows are ones an older version wrote to carry the commission they
    // corrected, and a zero or negative amount is a correction rather than
    // something somebody bought.
    db.commission.groupBy({
      by: ["affiliateId"],
      where: {
        affiliateId: { in: rankedIds },
        status: { notIn: ["VOIDED"] },
        adjustsCommissionId: null,
        amount: { gt: 0 },
        ...inWindow,
      },
      _count: { _all: true },
    }),
  ]);
  const affiliateById = new Map(affiliates.map((a) => [a.id, a]));
  const clicksById = new Map(clicks.map((c) => [c.affiliateId, c._count._all]));
  const salesById = new Map(sales.map((s) => [s.affiliateId, s._count._all]));

  return ranked.map(([id, totals]) => {
    const affiliate = affiliateById.get(id)!;
    return {
      id,
      name: affiliate.name,
      email: affiliate.email,
      clicks: clicksById.get(id) ?? 0,
      earned: totals.earned.sort((a, b) => a.currency.localeCompare(b.currency)),
      sales: salesById.get(id) ?? 0,
    };
  });
}

export type PayableGroup = {
  affiliateId: string;
  affiliateName: string | null;
  affiliateEmail: string;
  /** Where the affiliate wants to be paid, as they wrote it. */
  payoutDetails: string | null;
  currency: string;
  total: string;
  commissionIds: string[];
  /** Each commission behind `total` with its amount as rendered, two decimals. Mark paid binds these. */
  commissions: { id: string; amount: string }[];
  /** Set when the balance has not reached the program's minimum payout yet. */
  shortfall: Shortfall | null;
};

/**
 * What is ready to pay, per affiliate per currency. A balance below its
 * program's minimum payout is still listed, with its `shortfall`, so the
 * Payouts page can show it apart rather than hide it.
 *
 * Carries the exact commissions and amounts behind each total so the Pay
 * button can name them, rather than the mutation re-querying at write time and
 * sweeping in whatever turned payable in between (CONTEXT.md). Adjustment rows
 * are left out: a refund after payout is no longer recovered. Also excludes
 * anything at zero or below, so a stray negative row with a nulled adjustment
 * link can never sit in a group a payout button offers to pay.
 *
 * Each group is capped at `capPerGroup` rows (`markCommissionsPaid`'s own
 * `MAX_SHOWN` by default, the most a payout can ever bind), oldest first by
 * `payableAt` then `id` for a deterministic cut. Without a cap, an affiliate
 * and currency with more payable rows than Mark paid can ever accept could
 * never be paid from the bar at all ("The ledger refused that payout" on
 * every press). A row past the cap is simply left for a later payout, once
 * the ones ahead of it are marked paid; `total` and `commissionIds` always
 * match the rows actually included, so Mark paid binds exactly what was shown.
 */
export async function getPayableGroups(
  ownerId: string,
  merchantId: string,
  capPerGroup: number = MAX_SHOWN
): Promise<PayableGroup[]> {
  await assertOwnsMerchant(ownerId, merchantId);

  const [rows, shortfalls] = await Promise.all([
    db.commission.findMany({
      // A disputed commission is never PAYABLE, so OFFERABLE's dispute check
      // matches nothing today. It stays as a guard: a payout button must
      // never offer a held row.
      where: { ...OFFERABLE, affiliate: { merchantId } },
      select: {
        id: true,
        amount: true,
        currency: true,
        affiliate: { select: { id: true, name: true, email: true, payoutDetails: true } },
      },
      orderBy: [{ payableAt: "asc" }, { id: "asc" }],
    }),
    payableShortfalls({ merchantId }),
  ]);

  const groups = new Map<string, PayableGroup & { sum: Prisma.Decimal }>();
  for (const row of rows) {
    const key = shortfallKey(row.affiliate.id, row.currency);
    const existing = groups.get(key);
    // Past the cap for this affiliate and currency: left for a later payout,
    // never added to the total or the ids Mark paid would bind.
    if (existing && existing.commissionIds.length >= capPerGroup) continue;
    const shown = { id: row.id, amount: row.amount.toFixed(2) };
    if (existing) {
      existing.sum = existing.sum.add(row.amount);
      existing.commissionIds.push(row.id);
      existing.commissions.push(shown);
    } else {
      groups.set(key, {
        affiliateId: row.affiliate.id,
        affiliateName: row.affiliate.name,
        affiliateEmail: row.affiliate.email,
        payoutDetails: row.affiliate.payoutDetails,
        currency: row.currency,
        total: "0.00",
        commissionIds: [row.id],
        commissions: [shown],
        shortfall: shortfalls.get(key) ?? null,
        sum: row.amount,
      });
    }
  }

  return [...groups.values()]
    .map(({ sum, ...group }) => ({ ...group, total: sum.toFixed(2) }))
    .sort((a, b) => Number(b.total) - Number(a.total));
}

/**
 * How many payouts are ready: one per affiliate and currency, leaving out
 * balances below their minimum payout. For the sidebar badge.
 */
export async function countPayouts(merchantId: string): Promise<number> {
  const [groups, shortfalls] = await Promise.all([
    db.commission.groupBy({
      by: ["affiliateId", "currency"],
      where: { ...OFFERABLE, affiliate: { merchantId } },
    }),
    payableShortfalls({ merchantId }),
  ]);
  return groups.filter((g) => !shortfalls.has(shortfallKey(g.affiliateId, g.currency))).length;
}

export type PayoutRow = {
  id: string;
  affiliateId: string;
  affiliateName: string | null;
  affiliateEmail: string;
  currency: string;
  paidAt: Date;
  total: string;
  count: number;
  method: string | null;
  reference: string | null;
  note: string | null;
};

export type PayoutFilters = { currency: string | null; method: string | null };

/** Payouts already made, newest first. */
export async function listPayouts(
  ownerId: string,
  merchantId: string,
  { page, pageSize }: { page: number; pageSize: number },
  filters: PayoutFilters = { currency: null, method: null }
): Promise<{ rows: PayoutRow[]; total: number; currencies: string[] }> {
  await assertOwnsMerchant(ownerId, merchantId);

  const where: Prisma.PayoutWhereInput = {
    merchantId,
    ...(filters.currency && { currency: filters.currency }),
    // "none" is a payout made with no details given, or before methods were recorded.
    ...(filters.method && { method: filters.method === "none" ? null : filters.method }),
  };
  const [total, currencies, payouts] = await Promise.all([
    db.payout.count({ where }),
    db.payout.groupBy({ by: ["currency"], where: { merchantId }, orderBy: { currency: "asc" } }),
    db.payout.findMany({
      where,
      select: {
        id: true,
        currency: true,
        amount: true,
        paidAt: true,
        method: true,
        reference: true,
        note: true,
        affiliate: { select: { id: true, name: true, email: true } },
        _count: { select: { commissions: true } },
      },
      orderBy: [{ paidAt: "desc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  return {
    total,
    currencies: currencies.map((c) => c.currency),
    rows: payouts.map((p) => ({
      id: p.id,
      affiliateId: p.affiliate.id,
      affiliateName: p.affiliate.name,
      affiliateEmail: p.affiliate.email,
      currency: p.currency,
      paidAt: p.paidAt,
      total: p.amount.toFixed(2),
      count: p._count.commissions,
      method: p.method,
      reference: p.reference,
      note: p.note,
    })),
  };
}

/**
 * What an empty Payouts page can say: when the next pending commission
 * becomes payable, and whether any program sets a minimum payout at all.
 */
export async function getPayoutOutlook(
  ownerId: string,
  merchantId: string
): Promise<{ nextPayableAt: Date | null; hasMinimum: boolean }> {
  await assertOwnsMerchant(ownerId, merchantId);
  const [next, withMinimum] = await Promise.all([
    db.commission.findFirst({
      where: { merchantId, status: "PENDING", adjustsCommissionId: null, amount: { gt: 0 }, disputeOpenedAt: null },
      select: { payableAt: true },
      orderBy: { payableAt: "asc" },
    }),
    db.program.count({ where: { merchantId, minimumPayout: { gt: 0 } } }),
  ]);
  return { nextPayableAt: next?.payableAt ?? null, hasMinimum: withMinimum > 0 };
}

/**
 * The product's owed and payable-now totals on their own, for a screen that
 * does not need the rest of `getProductMetrics`. Same helper as the overview,
 * so the figures cannot disagree.
 */
export async function getOwedTotals(
  ownerId: string,
  merchantId: string
): Promise<{ owed: CurrencyTotal[]; payableNow: CurrencyTotal[] }> {
  await assertOwnsMerchant(ownerId, merchantId);
  const [owed, payable, shortfalls] = await Promise.all([
    owedTotals({ merchantId }),
    owedTotals({ merchantId }, ["PAYABLE"]),
    payableShortfalls({ merchantId }),
  ]);
  // Balances below their minimum payout are payable but not paid yet, as on
  // the Payouts page.
  const held = new Map<string, Prisma.Decimal>();
  for (const [key, shortfall] of shortfalls) {
    const currency = key.slice(key.lastIndexOf(":") + 1);
    held.set(currency, (held.get(currency) ?? new Prisma.Decimal(0)).add(shortfall.balance));
  }
  const payableNow = payable
    .map((t) => ({ currency: t.currency, total: new Prisma.Decimal(t.total).sub(held.get(t.currency) ?? 0).toFixed(2) }))
    .filter((t) => Number(t.total) > 0);
  return { owed, payableNow };
}

export type WebhookHealth = {
  lastEventAt: Date | null;
  last24h: number;
  recent: { id: string; type: string; status: string; at: Date }[];
};

export async function getWebhookHealth(
  ownerId: string,
  merchantId: string
): Promise<WebhookHealth> {
  await assertOwnsMerchant(ownerId, merchantId);

  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [last24h, recent] = await Promise.all([
    db.webhookEvent.count({ where: { merchantId, createdAt: { gte: dayAgo } } }),
    db.webhookEvent.findMany({
      where: { merchantId },
      select: { id: true, payload: true, status: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 12,
    }),
  ]);

  return {
    lastEventAt: recent[0]?.createdAt ?? null,
    last24h,
    recent: recent.map((event) => ({
      id: event.id,
      // The stored payload is the Stripe event itself. Falls back rather than
      // throwing, since a malformed payload is a debugging aid, not a crash.
      type:
        (event.payload as { type?: unknown } | null)?.type?.toString() ?? "unknown event",
      status: event.status,
      at: event.createdAt,
    })),
  };
}

export type AffiliateMetrics = {
  clicks: number;
  conversions: number;
  /** Percent with one decimal. Zero, never NaN, when nothing has been clicked. */
  conversionRate: number;
  /** Everything not yet sent: pending, flagged and payable, per currency. See `owedTotals`. */
  unpaid: CurrencyTotal[];
  /** Pending and flagged, as earned. */
  pending: CurrencyTotal[];
  /** Ready to be paid now. `unpaid` is always `pending` plus this. */
  payable: CurrencyTotal[];
  paid: CurrencyTotal[];
  series: DayPoint[];
  bucket: Bucket;
  /** Every currency earned in, most commissions first. */
  currencies: string[];
  current: Period;
  previous: Period | null;
};

/**
 * The affiliate's own numbers, shaped like getProductMetrics so both
 * dashboards read the same.
 *
 * No ownership assertion: an Affiliate id comes from their own session and
 * every query below is already scoped by it. There is no id to escape to.
 */
export async function getAffiliateMetrics(
  affiliateId: string,
  range: ChartRange | number = DEFAULT_RANGE
): Promise<AffiliateMetrics> {
  const affiliate = await db.affiliate.findUnique({
    where: { id: affiliateId },
    select: { createdAt: true },
  });
  const window = resolveRange(range, new Date(), affiliate?.createdAt ?? new Date());
  const since = window.since;
  const before = previousWindow(window, range);

  const [clickRows, commissionRows, statusRows, paidRows, unpaid, payable, previous] = await Promise.all([
    db.click.findMany({
      where: { affiliateId, ...VISITOR_CLICK, createdAt: { gte: since, lte: window.until } },
      select: { createdAt: true },
    }),
    db.commission.findMany({
      where: {
        affiliateId,
        createdAt: { gte: since, lte: window.until },
        // A void earned nothing, and an adjustment row is not a commission
        // they earned: a paid commission is final.
        status: { not: "VOIDED" },
        adjustsCommissionId: null,
      },
      select: { createdAt: true, amount: true, currency: true },
    }),
    // Pending and flagged only: an unpaid adjustment row counts nowhere, and
    // the migration only leaves them behind on statuses this never reads.
    db.commission.groupBy({
      by: ["currency", "status"],
      where: { affiliateId, adjustsCommissionId: null, status: { in: ["PENDING", "FLAGGED"] } },
      _sum: { amount: true },
    }),
    // Paid is history: a paid adjustment row a refund or lost chargeback wrote
    // before this feature really lowered what was handed over, so it stays in
    // the paid total, unlike its unpaid counterparts above.
    db.commission.groupBy({
      by: ["currency"],
      where: { affiliateId, status: "PAID" },
      _sum: { amount: true },
    }),
    owedTotals({ affiliateId }),
    owedTotals({ affiliateId }, ["PAYABLE"]),
    before ? periodFor({ affiliateId }, before) : Promise.resolve(null),
  ]);

  const series = emptySeries(window);
  const key = (d: Date) => bucketKey(d, window.bucket);
  for (const click of clickRows) {
    const point = series.get(key(click.createdAt));
    if (point) point.clicks += 1;
  }
  for (const commission of commissionRows) {
    const point = series.get(key(commission.createdAt));
    if (!point) continue;
    point.conversions += 1;
    const amount = commission.amount.toNumber();
    addAmount(point, commission.currency, amount, amount);
  }

  // statusRows is grouped by currency AND status, so folding PENDING and
  // FLAGGED into one "pending" bucket can produce two rows for the same
  // currency. totalsByCurrency does not merge duplicates, so they are summed
  // here first, with Prisma.Decimal rather than JS floats since this is money.
  const rowsFor = (statuses: readonly string[]) => {
    const byCurrency = new Map<string, Prisma.Decimal>();
    for (const row of statusRows) {
      if (!statuses.includes(row.status)) continue;
      const amount = row._sum.amount ?? new Prisma.Decimal(0);
      byCurrency.set(row.currency, (byCurrency.get(row.currency) ?? new Prisma.Decimal(0)).add(amount));
    }
    return [...byCurrency.entries()].map(([currency, amount]) => ({
      currency,
      _sum: { amount },
    }));
  };

  const clicks = clickRows.length;
  const conversions = commissionRows.length;

  return {
    clicks,
    conversions,
    conversionRate: clicks === 0 ? 0 : Math.round((conversions / clicks) * 1000) / 10,
    // FLAGGED sits with PENDING, matching toDisplayStatus: an Affiliate is
    // never shown a fraud check the Merchant has not finished reviewing.
    pending: totalsByCurrency(rowsFor(["PENDING", "FLAGGED"])),
    payable,
    unpaid,
    paid: totalsByCurrency(paidRows),
    series: [...series.values()],
    bucket: window.bucket,
    currencies: currenciesByUse([...series.values()]),
    current: { clicks, conversions, amounts: sumAmounts([...series.values()]) },
    previous,
  };
}

/**
 * Affiliate-referred sales booked in [from, to) across all of an Owner's
 * products, or one of them, one total per currency (lowercase ISO code, two
 * decimals, never converted). Live mode only. Voided sales (a full refund, a
 * confirmed self referral, a lost dispute) and flagged ones (a self referral
 * signal the Owner has not ruled on) count nothing, and a partial refund lowers
 * the sale in proportion to what it took from the commission. A refund that
 * lands after the commission was paid is not taken out (a paid commission is
 * final). The core API's attributedRevenue.
 */
export async function attributedRevenue(
  ownerId: string,
  range: { from: Date; to: Date },
  merchantId?: string
): Promise<{ currency: string; amount: string }[]> {
  const rows = await db.commission.findMany({
    where: {
      merchant: { ownerId, ...(merchantId ? { id: merchantId } : {}) },
      createdAt: { gte: range.from, lt: range.to },
      livemode: true,
      status: { notIn: ["VOIDED", "FLAGGED"] },
      adjustsCommissionId: null,
      saleAmount: { not: null },
    },
    select: { currency: true, saleAmount: true, amount: true, grossAmount: true },
  });
  const totals = new Map<string, Prisma.Decimal>();
  for (const row of rows) {
    let sale = row.saleAmount!;
    if (row.grossAmount && row.grossAmount.gt(0) && row.amount.lt(row.grossAmount)) {
      sale = sale.mul(row.amount).div(row.grossAmount);
    }
    totals.set(row.currency, (totals.get(row.currency) ?? new Prisma.Decimal(0)).add(sale));
  }
  return [...totals]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, total]) => ({ currency, amount: total.toFixed(2) }));
}
