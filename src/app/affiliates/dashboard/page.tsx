import { db } from "@/lib/db";
import { requireAffiliate } from "@/app/affiliates/requireAffiliate";
import { getAffiliateMetrics, pickCurrency, rangeFromQuery, type CurrencyTotal } from "@/lib/analytics";
import { getAffiliatePayoutDetails, listAffiliateCommissions, referralCounts } from "@/lib/affiliate";
import { listLinksWithStats, linkUrl } from "@/lib/affiliateLink";
import { termsLine } from "@/lib/format";
import { rewardStanding, termsFields, tierProgressLine } from "@/lib/rewards";
import { currentPaidCustomerCount } from "@/lib/worker/reward";
import { promoCodeOffer } from "@/lib/promoCode";
import { OverviewScreen } from "./OverviewCards";

/**
 * A layout only. Everything the screen shows is rendered by `OverviewScreen`,
 * which takes it all as props.
 */

/** Enough rows to fill the card at any height the band can take. */
const RECENT_COMMISSIONS = 6;

/**
 * One list of totals from several. Money is never converted, so a total is a
 * list with one entry per currency, and adding two of them is a merge on
 * currency rather than a sum. In minor units, so the cents of two decimal
 * strings do not drift through a float.
 */
function addTotals(...lists: CurrencyTotal[][]): CurrencyTotal[] {
  const minor = new Map<string, number>();
  for (const list of lists) {
    for (const entry of list) {
      minor.set(
        entry.currency,
        (minor.get(entry.currency) ?? 0) + Math.round(Number(entry.total) * 100)
      );
    }
  }
  return [...minor.entries()]
    .map(([currency, total]) => ({ currency, total: (total / 100).toFixed(2) }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
}

export default async function AffiliateOverviewPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; currency?: string }>;
}) {
  const { affiliateId, merchant } = await requireAffiliate();
  const query = await searchParams;
  const range = rangeFromQuery(query.range);

  const [metrics, links, commissions, referrals, program, promoCode, payoutDetails, paidCustomers] = await Promise.all([
    getAffiliateMetrics(affiliateId, range),
    listLinksWithStats(affiliateId),
    listAffiliateCommissions(affiliateId, { page: 1, pageSize: RECENT_COMMISSIONS }),
    referralCounts(affiliateId),
    // The terms line. The retention card follows referralCounts, which only
    // counts referrals made under a recurring program.
    db.affiliate.findUnique({
      where: { id: affiliateId },
      select: {
        customCommissionRate: true,
        program: {
          select: {
            defaultCommissionRate: true,
            commissionType: true,
            fixedCommissionAmount: true,
            fixedCommissionCurrency: true,
            rewardTiers: { select: { minCustomers: true, value: true } },
            commissionDurationType: true,
            commissionDurationMonths: true,
            attributionWindowDays: true,
            holdingPeriodDays: true,
          },
        },
      },
    }),
    promoCodeOffer(affiliateId),
    getAffiliatePayoutDetails(affiliateId),
    currentPaidCustomerCount(affiliateId),
  ]);

  // The reward their next commission earns, with the tier they reached. A
  // custom rate replaces the program's reward and its tiers.
  const standing = program
    ? rewardStanding({
        program: program.program,
        tiers: program.program.rewardTiers,
        customRate: program.customCommissionRate,
        paidCustomers,
      })
    : null;

  // The signup link: the one the merchant's own dashboard shows and the one in
  // every email they have had from this program.
  const primary = links.find((link) => link.isPrimary) ?? links[0] ?? null;

  return (
    <OverviewScreen
      referralUrl={primary ? linkUrl(merchant.websiteUrl, primary) : null}
      terms={
        program
          ? termsLine({
              ...termsFields(standing!.reward),
              durationType: program.program.commissionDurationType,
              durationMonths: program.program.commissionDurationMonths,
              attributionWindowDays: program.program.attributionWindowDays,
              holdingPeriodDays: program.program.holdingPeriodDays,
            })
          : ""
      }
      tierProgress={standing ? tierProgressLine(standing, paidCustomers) : null}
      promoCode={promoCode}
      recent={commissions.rows}
      series={metrics.series}
      bucket={metrics.bucket}
      current={metrics.current}
      previous={metrics.previous}
      currency={pickCurrency(metrics.currencies, query.currency)}
      currencies={metrics.currencies}
      range={range}
      // Everything a void has not taken away: what is still coming plus what
      // has already landed.
      earned={addTotals(metrics.unpaid, metrics.paid)}
      pending={metrics.pending}
      payable={metrics.payable}
      paid={metrics.paid}
      referrals={referrals}
      recurring={referrals.total > 0}
      payoutDetailsMissing={payoutDetails === null}
    />
  );
}
