import { formatMoney } from "@/lib/format";
import { SignupForm, type SignupFormAction, type SignupInvite } from "./SignupForm";

/**
 * The whole public signup screen, minus the data.
 *
 * Split out of `page.tsx` so it can be rendered with fixture values in the dev
 * kit: the page itself resolves the Merchant from the request Host and reads
 * the database, neither of which a preview can do.
 *
 * Two columns on a laptop, the offer beside the form, so the whole thing sits
 * in one viewport. The offer is the two numbers someone decides on: the rate,
 * and whether it keeps paying. How long a click stays credited is a rule of
 * ours, not a reason to sign up, and no affiliate program puts it in front of
 * someone who has not joined yet.
 */

export type SignupTerms = {
  /** Percentage, e.g. 20 for 20%. */
  rate: number;
  durationType: "ONE_TIME" | "FIXED_MONTHS" | "FOREVER";
  durationMonths: number | null;
  /** Set when the program pays a fixed amount per payment instead of the rate. */
  fixed?: { amount: string; currency: string } | null;
  /** What the affiliate's audience gets with their code. Null: no codes. */
  discount?: string | null;
  /** The tiers in one line, e.g. "30% from 10 paying customers · 35% from 25". Null: no tiers. */
  tiers?: string | null;
};

/** The line under the terms that shows the tiers, or null when there are none. */
export function tiersLine(terms: SignupTerms): string | null {
  return terms.tiers ? `Earn more as you bring more paying customers: ${terms.tiers}.` : null;
}

/** 20.00 reads as "20%", 12.50 as "12.5%". Nobody writes a rate with trailing zeros. */
export function formatRate(rate: number): string {
  return `${Number(rate.toFixed(2))}%`;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/**
 * What the rate is a share of, and how long commissions keep coming from a
 * customer, in plain words. The rate's hint carries the whole deal, so the
 * duration's hint adds what it leaves out rather than saying it again.
 */
export function durationTerm(terms: SignupTerms): { rateHint: string; value: string; hint: string } {
  const of = terms.fixed ? "on" : "of";
  if (terms.durationType === "FOREVER") {
    return { rateHint: `${of} every payment`, value: "Every payment", hint: "as long as the customer pays" };
  }
  if (terms.durationType === "FIXED_MONTHS") {
    // `durationMonths` is only ever null when durationType isn't
    // FIXED_MONTHS (see prisma/schema.prisma), so this is defensive, not
    // expected. Either way, a FIXED_MONTHS program must never fall through
    // to the one-time wording below, which reads as a weaker plan than it is.
    if (terms.durationMonths) {
      const months = plural(terms.durationMonths, "month");
      return { rateHint: `${of} every payment for ${months}`, value: months, hint: "from the customer's first payment" };
    }
    return { rateHint: `${of} every payment for a set period`, value: "For a set period", hint: "from the customer's first payment" };
  }
  return { rateHint: `${of} the first payment`, value: "First payment", hint: "one commission per customer" };
}

function Tile({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="flex flex-col gap-1 px-5 py-4">
      <p className="text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase">{label}</p>
      <p className="text-[22px] leading-7 font-medium tracking-[-0.02em] whitespace-nowrap text-neutral-900 tabular-nums">
        {value}
      </p>
      <p className="text-xs leading-4 text-muted-foreground text-pretty">{hint}</p>
    </div>
  );
}

export function SignupScreen({
  merchantName,
  terms,
  linkHost,
  action,
  invite = null,
  canReset = false,
}: {
  merchantName: string;
  terms: SignupTerms;
  /** Host the affiliate's link points at, e.g. "mokkit.co". No scheme, no trailing slash. */
  linkHost: string;
  action: SignupFormAction;
  /** The Owner's invite this signup came from: the email is theirs and fixed. */
  invite?: SignupInvite | null;
  /** The product has email on, so a forgotten password can be reset. */
  canReset?: boolean;
}) {
  const duration = durationTerm(terms);
  const tiers = tiersLine(terms);

  return (
    <div className="mx-auto grid w-full max-w-[960px] gap-10 lg:grid-cols-[minmax(0,1fr)_400px] lg:items-center lg:gap-16">
      <div className="flex flex-col gap-7">
        <div className="flex flex-col gap-3">
          <p className="text-xs font-medium tracking-[0.06em] text-muted-foreground uppercase">
            {invite ? `${merchantName} invited you` : `${merchantName} affiliate program`}
          </p>
          <h1 className="text-[32px] leading-[1.1] font-medium tracking-[-0.025em] text-balance sm:text-[38px]">
            Earn from the customers you send to {merchantName}
          </h1>
        </div>

        <div className="flex flex-col divide-y divide-neutral-200 overflow-hidden rounded-(--radius) border border-neutral-300 bg-white sm:max-w-[440px]">
          <div className="grid grid-cols-1 divide-y divide-neutral-200 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
            <Tile label="You earn" value={terms.fixed ? formatMoney(terms.fixed.amount, terms.fixed.currency) : formatRate(terms.rate)} hint={duration.rateHint} />
            <Tile label="Earn on" value={duration.value} hint={duration.hint} />
          </div>
          {/* A reason to join on its own: something to offer an audience. */}
          {terms.discount && <Tile label="Your audience gets" value={terms.discount} hint="with your own promo code" />}
        </div>
        {tiers && <p className="-mt-3 text-sm text-muted-foreground text-pretty sm:max-w-[440px]">{tiers}</p>}
      </div>

      <SignupForm action={action} linkHost={linkHost} invite={invite} canReset={canReset} />
    </div>
  );
}
