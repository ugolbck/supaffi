"use client";

import { useActionState, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Field, FormCard } from "@/components/Field";
import { Term } from "@/components/Term";
import { NO_DISCOUNT, type ProgramFormValues } from "@/lib/programValidation";
import type { CouponList } from "@/lib/coupon";

type Action = (prev: { error: string }, formData: FormData) => Promise<{ error: string }>;

export const TERMS_DEFAULTS: ProgramFormValues = {
  name: "",
  defaultCommissionRate: "20",
  commissionDurationType: "FOREVER",
  commissionDurationMonths: "",
  attributionWindowDays: "60",
  holdingPeriodDays: "30",
};

// Passed to the Select as `items` so the trigger shows the sentence rather
// than the raw enum name it submits.
const DURATIONS: Record<string, string> = {
  FOREVER: "of every payment, forever",
  FIXED_MONTHS: "of every payment, for a set time",
  ONE_TIME: "of the first payment only",
};

const NUMBER = "w-20 tabular-nums";

/** The program's discount field: the coupons to pick from and the current pick. */
export type DiscountField = {
  coupons: CouponList;
  /** The stored coupon id, or null for none. */
  value: string | null;
  /** Where the Owner replaces a key that cannot list coupons. */
  replaceKeyHref: string;
  /** Where the Owner makes a coupon when there is none to pick. */
  create: { href: string; label: string };
  /** Whether affiliate links apply the discount. */
  linkDiscount: boolean;
};

/** The program's after fees setting, and whether the key can read fees. */
export type FeesField = {
  afterFees: boolean;
  /** Null when there is nothing to check, as on Polar, whose fee comes with the sale. */
  access: { ok: true } | { ok: false; error: string; keyLacksPermission?: true } | null;
  /** Where the Owner replaces a key that cannot read fees. */
  replaceKeyHref: string;
};

/**
 * Labels above their fields on one card, the layout every form shares. Only
 * the two windows carry a qualifier, because they are the only labels here
 * that do not explain themselves.
 */
export function TermsForm({
  action,
  initial = TERMS_DEFAULTS,
  askName = true,
  signupOpen,
  askMinimum = false,
  discount,
  fees,
  submitLabel,
}: {
  action: Action;
  initial?: ProgramFormValues;
  /** Off in onboarding: the first program takes the product's name. */
  askName?: boolean;
  /** Shown only where it is set: onboarding's first program is always open. */
  signupOpen?: boolean;
  /** Off in onboarding, which keeps the first program short. */
  askMinimum?: boolean;
  /** Left out where there is no Stripe key to list coupons with yet. */
  discount?: DiscountField;
  /** Left out in onboarding, which keeps the first program short. */
  fees?: FeesField;
  submitLabel: string;
}) {
  const [state, formAction, pending] = useActionState(action, { error: "" });
  const [duration, setDuration] = useState(initial.commissionDurationType);

  return (
    <form action={formAction} className="flex flex-col gap-6">
      <FormCard>
        {askName && (
          <Field label="Program name" htmlFor="program-name">
            <Input id="program-name" name="name" defaultValue={initial.name} placeholder="Partners" required />
          </Field>
        )}

        <Field label="Commission" htmlFor="program-rate">
          <div className="flex items-center gap-2">
            <div className="relative shrink-0">
              <Input
                id="program-rate"
                name="defaultCommissionRate"
                type="number"
                min="1"
                max="100"
                step="1"
                defaultValue={initial.defaultCommissionRate}
                required
                className="w-24 pr-7 tabular-nums"
              />
              <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-muted-foreground">
                %
              </span>
            </div>
            <Select
              name="commissionDurationType"
              items={DURATIONS}
              value={duration}
              onValueChange={(value) => setDuration(String(value))}
            >
              <SelectTrigger className="h-9 min-w-0 flex-1 cursor-pointer" aria-label="How long commission is paid">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(DURATIONS).map(([value, label]) => (
                  <SelectItem key={value} value={value} className="cursor-pointer">
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </Field>

        {duration === "FIXED_MONTHS" && (
          <Field label="Number of months" htmlFor="program-months">
            <Input
              id="program-months"
              name="commissionDurationMonths"
              type="number"
              min="1"
              step="1"
              defaultValue={initial.commissionDurationMonths || "12"}
              className={NUMBER}
            />
          </Field>
        )}

        {/* The same words the affiliate sees on their signup page, not the
            model's. What the number means sits behind the underline. */}
        <div className="grid grid-cols-2 gap-5">
          <Field
            label={<Term tip="A sale counts for the affiliate if it happens within this many days of their click.">Time to buy</Term>}
            htmlFor="program-window"
          >
            <div className="flex items-center gap-2">
              <Input
                id="program-window"
                name="attributionWindowDays"
                type="number"
                min="1"
                step="1"
                defaultValue={initial.attributionWindowDays}
                required
                className={NUMBER}
              />
              <span className="text-sm text-muted-foreground">days</span>
            </div>
          </Field>

          <Field
            label={<Term tip="A commission waits this long before it is yours to pay, so a refund can still cancel it.">Paid after</Term>}
            htmlFor="program-hold"
          >
            <div className="flex items-center gap-2">
              <Input
                id="program-hold"
                name="holdingPeriodDays"
                type="number"
                min="1"
                step="1"
                defaultValue={initial.holdingPeriodDays}
                required
                className={NUMBER}
              />
              <span className="text-sm text-muted-foreground">days</span>
            </div>
          </Field>
        </div>

        {askMinimum && (
          <Field
            label={<Term tip="An affiliate is paid once they are owed at least this much.">Minimum payout</Term>}
            htmlFor="program-minimum"
          >
            <Input
              id="program-minimum"
              name="minimumPayout"
              type="number"
              min="0"
              step="0.01"
              defaultValue={initial.minimumPayout ?? ""}
              placeholder="None"
              className="w-28 tabular-nums"
            />
          </Field>
        )}

        {discount && <Discount {...discount} />}

        {fees && <AfterFees {...fees} />}

        {signupOpen !== undefined && (
          <label className="flex cursor-pointer items-center gap-2.5 text-sm">
            <Checkbox name="signupOpen" defaultChecked={signupOpen} className="cursor-pointer" />
            <Term tip="When off, people can join only by invite.">
              Public signup
            </Term>
          </label>
        )}
      </FormCard>

      {state.error && (
        <p role="alert" className="text-[13px] text-status-danger">
          {state.error}
        </p>
      )}
      <div>
        <Button type="submit" size="lg" className="cursor-pointer" disabled={pending}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

/**
 * Which of the provider's discounts the program's promo codes give. A coupon that is stored
 * but no longer listed (expired, used up) stays selectable under its id, so
 * opening the form and saving it does not quietly take the discount away.
 */
function Discount({ coupons, value, replaceKeyHref, create, linkDiscount }: DiscountField) {
  const [picked, setPicked] = useState(value ?? NO_DISCOUNT);
  const label = <Term tip="What customers get with an affiliate's promo code or link.">Customer discount</Term>;

  if (!coupons.ok) {
    return (
      <Field label={label}>
        <p className="flex h-9 items-center gap-1.5 text-[13px] text-muted-foreground">
          {coupons.error}
          {coupons.keyLacksPermission && (
            <Link href={replaceKeyHref} className="cursor-pointer font-medium text-foreground underline underline-offset-[3px]">
              Update key
            </Link>
          )}
        </p>
      </Field>
    );
  }

  const items: Record<string, string> = { [NO_DISCOUNT]: "None" };
  for (const c of coupons.coupons) items[c.id] = c.name ? `${c.name} · ${c.label}` : c.label;
  if (value && !(value in items)) items[value] = value;

  return (
    <Field label={label} htmlFor="program-discount">
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <Select name="discountRef" items={items} value={picked} onValueChange={(next) => setPicked(String(next))}>
            <SelectTrigger id="program-discount" className="h-9 min-w-0 flex-1 cursor-pointer">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(items).map(([id, text]) => (
                <SelectItem key={id} value={id} className="cursor-pointer">
                  {text}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {Object.keys(items).length === 1 && (
            <a
              href={create.href}
              target="_blank"
              rel="noreferrer"
              className="shrink-0 cursor-pointer text-[13px] font-medium underline underline-offset-[3px]"
            >
              {create.label}
            </a>
          )}
        </div>
        {picked !== NO_DISCOUNT && (
          <label className="flex cursor-pointer items-center gap-2.5 text-sm">
            <Checkbox name="linkDiscount" defaultChecked={linkDiscount} className="cursor-pointer" />
            <Term tip="Customers who come from an affiliate's link get the discount without typing a code.">Apply automatically</Term>
          </label>
        )}
      </div>
    </Field>
  );
}

/**
 * Whether commissions are earned on the sale minus the payment provider's
 * fee. A key that cannot read fees is said under the box once it is ticked,
 * with the way to replace it, as the discount field does.
 */
function AfterFees({ afterFees, access, replaceKeyHref }: FeesField) {
  const [checked, setChecked] = useState(afterFees);

  return (
    <div className="flex flex-col gap-1.5">
      <label className="flex cursor-pointer items-center gap-2.5 text-sm">
        <Checkbox
          name="afterFees"
          checked={checked}
          onCheckedChange={(next) => setChecked(next === true)}
          className="cursor-pointer"
        />
        <Term tip="Commission is earned on the sale minus the payment provider's fee.">After payment fees</Term>
      </label>
      {checked && access && !access.ok && (
        <p className="flex items-center gap-1.5 pl-[26px] text-[13px] text-muted-foreground">
          {access.error}
          {access.keyLacksPermission && (
            <Link href={replaceKeyHref} className="cursor-pointer font-medium text-foreground underline underline-offset-[3px]">
              Update key
            </Link>
          )}
        </p>
      )}
    </div>
  );
}
