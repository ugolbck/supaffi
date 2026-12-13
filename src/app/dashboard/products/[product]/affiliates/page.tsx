import { redirect, notFound } from "next/navigation";
import { SetDomainFirst } from "@/components/SetDomainFirst";
import Link from "next/link";
import { requireOwner } from "@/app/requireOwner";
import { getMerchantForOwnerBySlug } from "@/lib/merchant";
import { listProgramsForMerchant } from "@/lib/program";
import {
  listAffiliatesForMerchant,
  getAffiliateSignals,
  getAffiliateDetails,
  referralCounts,
  AFFILIATES_PAGE_SIZE,
} from "@/lib/affiliate";
import { getProductMetrics } from "@/lib/analytics";
import { formatMoney, money, moneyHint, formatDate } from "@/lib/format";
import { signupLinkFor } from "@/lib/url";
import { linkUrl, listLinksWithStats } from "@/lib/affiliateLink";
import { listPromoCodesWithStats, promoCodeOffer } from "@/lib/promoCode";
import { paymentProviderFor } from "@/lib/payments";
import { productHasEmail } from "@/lib/mail";
import { Button } from "@/components/ui/button";
import { CopyLinkButton } from "@/components/CopyLinkButton";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Page, PageTitle, Section } from "@/components/dashboard/Page";
import { AffiliateFilters } from "./AffiliateFilters";
import { AffiliateTable, type AffiliateRowView } from "./AffiliateTable";
import { AffiliateSheet, type SheetAffiliate } from "./AffiliateSheet";
import { InviteButton } from "./InviteButton";

/**
 * Everyone promoting this product, and what they have brought in.
 *
 * One affiliate is read in a sheet the URL selects, so the panel is rendered
 * here rather than held on the client: a program change or a rate override
 * lands back on this page and the sheet is simply drawn again from the new
 * rows. The leaderboard that used to sit beside the list is gone; ranking
 * affiliates is the overview's job and the list already sorts and filters.
 */



export default async function AffiliatesPage({
  params,
  searchParams,
}: {
  params: Promise<{ product: string }>;
  searchParams: Promise<{ program?: string; q?: string; page?: string; affiliate?: string; invite?: string; status?: string }>;
}) {
  const { product } = await params;
  const query = await searchParams;
  const ownerId = await requireOwner();
  const merchant = await getMerchantForOwnerBySlug(ownerId, product);
  if (!merchant) notFound();

  const base = `/dashboard/products/${merchant.slug}`;
  const page = Math.max(1, Math.floor(Number(query.page)) || 1);

  const programs = await listProgramsForMerchant(ownerId, merchant.id);
  // The program the empty state's copy button links to: the first one still open to signup.
  const firstProgram = programs.find((p) => p.signupOpen) ?? null;

  // The URL carries a program slug like every other route here, so the filter
  // is resolved to an id rather than a cuid ever reaching the address bar.
  const programSlug = query.program ?? null;
  const filterProgram = programSlug ? programs.find((p) => p.slug === programSlug) ?? null : null;
  const filters = {
    programId: filterProgram?.id ?? null,
    query: query.q ?? null,
    declined: query.status === "declined",
  };
  const anyFilterActive = Boolean(filters.programId || filters.query || filters.declined);

  const [{ rows, total }, signals, metrics] = await Promise.all([
    listAffiliatesForMerchant(ownerId, merchant.id, filters, {
      page,
      pageSize: AFFILIATES_PAGE_SIZE,
    }),
    getAffiliateSignals(ownerId, merchant.id),
    getProductMetrics(ownerId, merchant.id),
  ]);

  const signupLink = firstProgram && merchant.domain
    ? signupLinkFor(merchant.domain, firstProgram.slug, firstProgram.slug)
    : null;

  const totalPages = Math.max(1, Math.ceil(total / AFFILIATES_PAGE_SIZE));

  // A hand-edited page number past the end would otherwise put an empty table
  // under a label counting rows that are not there. Clamping only the label
  // would swap one lie for another, so the URL is corrected instead.
  if (page > totalPages) {
    const corrected = hrefWith({ page: totalPages > 1 ? String(totalPages) : null });
    redirect(`${base}/affiliates${corrected === "?" ? "" : corrected}`);
  }


  // Every href keeps the filters already on and changes one thing. The
  // selected affiliate is one of them, which is what makes a row a link.
  function hrefWith(changes: Record<string, string | null>): string {
    const params = new URLSearchParams();
    const current: Record<string, string | null> = {
      program: programSlug,
      q: filters.query,
      status: filters.declined ? "declined" : null,
      page: page > 1 ? String(page) : null,
      ...changes,
    };
    for (const [key, value] of Object.entries(current)) {
      if (value) params.set(key, value);
    }
    const search = params.toString();
    return search ? `?${search}` : "?";
  }

  // Task D3: how many of an affiliate's referrals still pay. Batched behind a
  // single Promise.all keyed on this page's own ids (referralCounts, Task
  // A5), never called per row inside the render below. Only referrals made
  // under a recurring program are counted, so an affiliate with none shows
  // nothing.
  const counts = await Promise.all(rows.map((row) => referralCounts(row.id)));
  const referralCountsById = new Map(rows.map((row, i) => [row.id, counts[i]]));

  // An affiliate who has earned nothing still gets a currency on their zero.
  const fallbackCurrency = metrics.currencies[0] ?? null;

  const view: AffiliateRowView[] = rows.map((row) => {
    const counts = referralCountsById.get(row.id);
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      referralCode: row.referralCode,
      status: row.status,
      programName: row.programName,
      clicks: row.clicks,
      conversions: row.conversions,
      earned: money(row.earned, fallbackCurrency),
      earnedHint: moneyHint(row.earned) ?? null,
      rate: `${row.commissionRate}%`,
      rateIsOverride: row.rateIsOverride,
      // Nothing when the program has no recurring commission to churn out of,
      // or when nobody has converted yet.
      retention:
        counts && counts.total > 0 ? `${counts.active}/${counts.total}` : null,
      joined: formatDate(row.createdAt),
      href: hrefWith({ affiliate: row.id }),
    };
  });

  // Only an affiliate on the page being read can be opened: the id in the URL
  // is a selection within this list, not a route of its own.
  const selected = query.affiliate ? rows.find((r) => r.id === query.affiliate) ?? null : null;

  let sheetAffiliate: SheetAffiliate | null = null;
  if (selected) {
    const [details, links, promoCodes, offer, canEmail] = await Promise.all([
      getAffiliateDetails(ownerId, merchant.id, [selected.id]),
      listLinksWithStats(selected.id),
      listPromoCodesWithStats(selected.id),
      promoCodeOffer(selected.id),
      productHasEmail(merchant.id),
    ]);
    const detail = details[selected.id];
    sheetAffiliate = {
      id: selected.id,
      name: selected.name,
      email: selected.email,
      status: selected.status,
      joinedAt: formatDate(selected.createdAt),
      programId: selected.programId,
      programName: selected.programName,
      rate: selected.commissionRate,
      rateIsOverride: selected.rateIsOverride,
      payoutDetails: detail?.payoutDetails ?? null,
      hasPassword: detail?.hasPassword ?? true,
      canEmail,
      links: links.map((l) => ({
        url: linkUrl(merchant.websiteUrl, l),
        clicks: l.clicks,
      })),
      promoCodes: promoCodes.map((c) => ({
        id: c.id,
        code: c.code,
        issued: c.issued,
        off: c.off,
        discountLabel: c.discountLabel,
        sales: c.conversions,
        earned: [money(c.earned, fallbackCurrency), moneyHint(c.earned)].filter(Boolean).join(" · "),
      })),
      codeToIssue: offer?.kind === "claim" ? { suggested: offer.suggested, discountLabel: offer.discountLabel } : null,
      promoProvider: paymentProviderFor(merchant).promoCodes ? paymentProviderFor(merchant).name : null,
      commissions: (detail?.commissions ?? []).map((c) => ({
        id: c.id,
        date: formatDate(c.createdAt),
        // Never summed across currencies, so each line carries its own.
        amount: formatMoney(c.amount, c.currency),
        status: c.status,
      })),
    };
  }

  const newProgramButton = (
    <Button size="sm" className="cursor-pointer" render={<Link href={`${base}/programs?new=1`} />}>
      New program
    </Button>
  );

  // The header's button sits in the filter toolbar, so it takes the toolbar's
  // control height rather than the empty state's smaller one.
  const toolbarNewProgramButton = (
    <Button className="cursor-pointer" render={<Link href={`${base}/programs?new=1`} />}>
      New program
    </Button>
  );

  // Where Invite sits: a program to invite to, and a subdomain the link can
  // point at. Without the subdomain, the way to set it instead.
  const inviteControl = (size?: "sm", defaultOpen = false) =>
    merchant.domain ? (
      <InviteButton
        product={{ id: merchant.id, slug: merchant.slug }}
        programs={programs.map((p) => ({ id: p.id, name: p.name }))}
        defaultProgramId={filterProgram?.id ?? null}
        defaultOpen={defaultOpen}
        size={size}
      />
    ) : (
      <SetDomainFirst slug={merchant.slug} />
    );

  const programCount = programs.length === 1 ? "1 program" : `${programs.length} programs`;

  // What closing the sheet goes back to: this same list, filters and page kept.
  const unselected = hrefWith({ affiliate: null });
  const listHref = `${base}/affiliates${unselected === "?" ? "" : unselected}`;

  return (
    <Page>
      <PageTitle
        title="Affiliates"
        subtitle={`${signals.total} in ${programCount}${signals.waiting > 0 ? `, ${signals.waiting} waiting` : ""}`}
        actions={
          <>
            <AffiliateFilters
              programs={programs.map((p) => ({ slug: p.slug, name: p.name }))}
              programSlug={programSlug}
              query={filters.query ?? ""}
              declined={filters.declined}
              declinedCount={signals.declined}
              anyFilterActive={anyFilterActive}
            />
            {programs.length > 0 ? inviteControl(undefined, query.invite === "1") : toolbarNewProgramButton}
          </>
        }
      />

      {/* Flush and clipped: the rows are the card, and the table scrolls
          inside it so the page never does. */}
      <Section flush scroll className="overflow-hidden">
        <AffiliateTable
          rows={view}
          selectedId={selected?.id ?? null}
          filtered={anyFilterActive}
          product={{ id: merchant.id, slug: merchant.slug }}
          emptyAction={
            programs.length === 0 ? (
              newProgramButton
            ) : signupLink ? (
              <CopyLinkButton size="sm" link={signupLink} label="Copy link" />
            ) : firstProgram ? (
              <SetDomainFirst slug={merchant.slug} />
            ) : (
              inviteControl("sm")
            )
          }
        />
      </Section>

      <TablePagination
        page={page}
        pageSize={AFFILIATES_PAGE_SIZE}
        total={total}
        hrefFor={(p) => hrefWith({ page: p > 1 ? String(p) : null })}
      />

      {sheetAffiliate && (
        <AffiliateSheet
          affiliate={sheetAffiliate}
          productDomain={merchant.domain}
          programs={programs.map((p) => ({ id: p.id, name: p.name }))}
          product={{ id: merchant.id, slug: merchant.slug }}
          listHref={listHref}
        />
      )}
    </Page>
  );
}
