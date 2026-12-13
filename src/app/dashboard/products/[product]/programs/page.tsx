import { notFound } from "next/navigation";
import { SetDomainFirst } from "@/components/SetDomainFirst";
import Link from "next/link";
import { Plus } from "lucide-react";
import type { CommissionDurationType, CommissionType } from "@prisma/client";
import { requireOwner } from "@/app/requireOwner";
import { getMerchantForOwnerBySlug } from "@/lib/merchant";
import { couponsForProgramForm, listProgramsForMerchant, stripeTestMode } from "@/lib/program";
import type { ProgramFormValues } from "@/lib/programValidation";
import { signupLinkFor } from "@/lib/url";
import { baseReward, formatReward, tiersSummary } from "@/lib/rewards";
import { polarDashboardUrl } from "@/lib/payments/polar/webhookEvents";
import { Button } from "@/components/ui/button";
import { Page, PageTitle } from "@/components/dashboard/Page";
import { ProgramCard } from "@/components/dashboard/ProgramCard";
import { ProgramSheet } from "./ProgramSheet";
import { createProgramAction, updateProgramAction } from "./programActions";

/**
 * Every set of terms this product offers, one card each, with creating and
 * editing in a sheet the URL opens: ?new=1 for a fresh one, ?edit=<id> for an
 * existing one. The two routes those used to be redirect here, so a bookmark
 * still lands on the right panel.
 */

type Program = {
  id: string;
  slug: string;
  name: string;
  defaultCommissionRate: unknown;
  commissionDurationType: CommissionDurationType;
  commissionDurationMonths: number | null;
  attributionWindowDays: number;
  holdingPeriodDays: number;
  signupOpen: boolean;
  discountRef: string | null;
  discountLabel: string | null;
  linkDiscount: boolean;
  minimumPayout: string | null;
  commissionType: CommissionType;
  fixedCommissionAmount: string | null;
  fixedCommissionCurrency: string | null;
  rewardTiers: { minCustomers: number; value: string }[];
  affiliateCount: number;
};

function durationLabel(p: Program): string {
  if (p.commissionDurationType === "FOREVER") return "forever";
  if (p.commissionDurationType === "ONE_TIME") return "on the first payment";
  // The month count is nullable in the schema even for FIXED_MONTHS, so this
  // says what is known rather than inventing a number.
  if (p.commissionDurationMonths === null) return "for a fixed term";
  return `for ${p.commissionDurationMonths} month${p.commissionDurationMonths === 1 ? "" : "s"}`;
}

function toFormValues(p: Program): ProgramFormValues {
  return {
    name: p.name,
    defaultCommissionRate: String(p.defaultCommissionRate),
    commissionDurationType: p.commissionDurationType,
    commissionDurationMonths: p.commissionDurationMonths
      ? String(p.commissionDurationMonths)
      : "",
    attributionWindowDays: String(p.attributionWindowDays),
    holdingPeriodDays: String(p.holdingPeriodDays),
    minimumPayout: p.minimumPayout ?? "",
    commissionType: p.commissionType,
    fixedAmount: p.fixedCommissionAmount ?? "",
    fixedCurrency: p.fixedCommissionCurrency ?? "",
    tiers: p.rewardTiers.map((t) => ({ minCustomers: String(t.minCustomers), value: String(Number(t.value)) })),
  };
}

export default async function ProgramsPage({
  params,
  searchParams,
}: {
  params: Promise<{ product: string }>;
  searchParams: Promise<{ new?: string; edit?: string }>;
}) {
  const { product } = await params;
  const query = await searchParams;
  const ownerId = await requireOwner();
  const merchant = await getMerchantForOwnerBySlug(ownerId, product);
  if (!merchant) notFound();

  const base = `/dashboard/products/${merchant.slug}/programs`;
  const programs = await listProgramsForMerchant(ownerId, merchant.id);
  const defaultSlug = programs.find((p) => p.signupOpen)?.slug ?? null;
  const productRef = { id: merchant.id, slug: merchant.slug };

  // An id that names nothing opens nothing, rather than an empty form.
  const editing = query.edit ? programs.find((p) => p.id === query.edit) ?? null : null;
  // Asked of Stripe only while a form is open, never for the list itself.
  const coupons = query.new || editing ? await couponsForProgramForm(ownerId, merchant.id) : null;
  const stripeTest = coupons && merchant.paymentProvider === "STRIPE" ? await stripeTestMode(ownerId, merchant.id) : false;
  const discountFor = (p: Program | null) =>
    coupons
      ? {
          coupons,
          value: p?.discountRef ?? null,
          linkDiscount: p?.linkDiscount ?? false,
          replaceKeyHref: `/dashboard/products/${merchant.slug}/settings?replace=payment-key`,
          create:
            merchant.paymentProvider === "POLAR"
              ? { href: polarDashboardUrl(merchant.paymentSandbox), label: "Open Polar" }
              : { href: `https://dashboard.stripe.com/${stripeTest ? "test/" : ""}coupons/create`, label: "Create a coupon in Stripe" },
        }
      : undefined;

  return (
    <Page>
      <PageTitle
        title="Programs"
        actions={
          <Button className="cursor-pointer" render={<Link href={`${base}?new=1`} />}>
            <Plus data-icon="inline-start" /> New program
          </Button>
        }
      />

      {/* Content sized rows, scrolling as a set: the cards say what they have
          to say and the page underneath them never scrolls. */}
      <div className="grid min-h-0 flex-1 grid-cols-1 content-start gap-4 overflow-y-auto lg:grid-cols-2">
        {programs.map((p) => (
          <ProgramCard
            key={p.id}
            name={p.name}
            rate={formatReward(baseReward(p))}
            tiers={tiersSummary(p, p.rewardTiers)}
            duration={durationLabel(p)}
            attributionDays={p.attributionWindowDays}
            holdingDays={p.holdingPeriodDays}
            affiliateCount={p.affiliateCount}
            affiliatesHref={`/dashboard/products/${merchant.slug}/affiliates?program=${p.slug}`}
            inviteHref={`/dashboard/products/${merchant.slug}/affiliates?program=${p.slug}&invite=1`}
            discount={p.discountRef ? p.discountLabel : null}
            throughLinks={!!p.discountRef && p.linkDiscount}
            signupLink={p.signupOpen && merchant.domain ? signupLinkFor(merchant.domain, p.slug, defaultSlug) : null}
            unlinked={p.signupOpen && !merchant.domain ? <SetDomainFirst slug={merchant.slug} className="px-2" /> : undefined}
            editHref={`${base}?edit=${p.id}`}
          />
        ))}
      </div>

      {query.new && (
        <ProgramSheet
          title="New program"
          action={createProgramAction.bind(null, productRef)}
          signupOpen
          discount={discountFor(null)}
          listHref={base}
        />
      )}
      {editing && (
        <ProgramSheet
          title={`Edit ${editing.name}`}
          action={updateProgramAction.bind(null, productRef, editing.id)}
          initial={toFormValues(editing)}
          signupOpen={editing.signupOpen}
          discount={discountFor(editing)}
          listHref={base}
        />
      )}
    </Page>
  );
}
