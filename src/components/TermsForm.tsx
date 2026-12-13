"use client";

import { useActionState, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Field, FormCard } from "@/components/Field";
import { Term } from "@/components/Term";
import { NO_DISCOUNT, type ProgramFormValues } from "@/lib/programValidation";
import type { CouponList } from "@/lib/coupon";
import { MAX_TIERS } from "@/lib/rewards";
import { Plus, X } from "lucide-react";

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
// than the raw enum name it submits. A fixed amount is paid "on" a payment.
function durations(of: string): Record<string, string> {
  return {
    FOREVER: `${of} every payment, forever`,
    FIXED_MONTHS: `${of} every payment, for a set time`,
    ONE_TIME: `${of} the first payment only`,
  };
}


type TierRow = { key: number; minCustomers: string; value: string };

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
  askReward = false,
  submitLabel,
}: {
  action: Action;
  initial?: ProgramFormValues;
  /** Off in onboarding, which pays a percentage and has no tiers. */
  askReward?: boolean;
  /** Off in onboarding: the first program takes the product's name. */
  askName?: boolean;
  /** Shown only where it is set: onboarding's first program is always open. */
  signupOpen?: boolean;
  /** Off in onboarding, which keeps the first program short. */
  askMinimum?: boolean;
  /** Left out where there is no Stripe key to list coupons with yet. */
  discount?: DiscountField;
  submitLabel: string;
}) {
  const [state, formAction, pending] = useActionState(action, { error: "" });
  const [duration, setDuration] = useState(initial.commissionDurationType);
  const [type, setType] = useState(initial.commissionType ?? "PERCENTAGE");
  const [currency, setCurrency] = useState((initial.fixedCurrency || "usd").toUpperCase());
  const [tiers, setTiers] = useState<TierRow[]>(() =>
    (initial.tiers ?? []).map((t, key) => ({ key, ...t }))
  );
  const fixed = askReward && type === "FIXED";
  const DURATIONS = durations(fixed ? "on" : "of");

  return (
    <form action={formAction} className="flex flex-col gap-6">
      <FormCard>
        {askName && (
          <Field label="Program name" htmlFor="program-name">
            <Input id="program-name" name="name" defaultValue={initial.name} placeholder="Partners" required />
          </Field>
        )}

        {/* A percentage or a fixed amount, switched from the label row
            rather than from a field of its own. */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between gap-4">
            <Label htmlFor={fixed ? "program-amount" : "program-rate"}>Commission</Label>
            {askReward && (
              <>
                <input type="hidden" name="commissionType" value={type} />
                <button
                  type="button"
                  onClick={() => setType(fixed ? "PERCENTAGE" : "FIXED")}
                  className="cursor-pointer text-[13px] text-muted-foreground underline-offset-[3px] hover:text-foreground hover:underline"
                >
                  {fixed ? "Use a percentage" : "Use a fixed amount"}
                </button>
              </>
            )}
          </div>
          <div className="flex items-center gap-2">
            {/* Kept on the page while hidden, so switching back to a
                percentage finds the rate where it was. */}
            <div className={fixed ? "hidden" : "relative shrink-0"}>
              <Input
                id="program-rate"
                name="defaultCommissionRate"
                type="number"
                min="1"
                max="100"
                step="1"
                defaultValue={initial.defaultCommissionRate}
                required={!fixed}
                // Not submitted with a fixed amount, which keeps the stored rate.
                disabled={fixed}
                className="w-24 pr-7 tabular-nums"
              />
              <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-muted-foreground">
                %
              </span>
            </div>
            {fixed && (
              <>
                <Input
                  id="program-amount"
                  name="fixedAmount"
                  type="number"
                  min="0.01"
                  step="0.01"
                  defaultValue={initial.fixedAmount ?? ""}
                  placeholder="10.00"
                  required
                  className="w-24 tabular-nums"
                />
                <Input
                  name="fixedCurrency"
                  aria-label="Currency"
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                  maxLength={3}
                  required
                  className="w-16 uppercase"
                />
              </>
            )}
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
          {fixed && (
            <p className="mt-1.5 text-[13px] text-muted-foreground">
              Sales in a currency other than {currency || "this one"} earn nothing.
            </p>
          )}
        </div>

        {askReward && <Tiers rows={tiers} setRows={setTiers} unit={fixed ? currency : "%"} />}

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
 * Up to three higher rewards, each reached at a number of paying customers.
 * Rows submit in pairs; the server checks they climb.
 */
function Tiers({
  rows,
  setRows,
  unit,
}: {
  rows: TierRow[];
  setRows: (rows: TierRow[]) => void;
  /** "%" or the fixed amount's currency code. */
  unit: string;
}) {
  const update = (key: number, change: Partial<TierRow>) =>
    setRows(rows.map((row) => (row.key === key ? { ...row, ...change } : row)));
  const add = () => setRows([...rows, { key: Math.max(-1, ...rows.map((r) => r.key)) + 1, minCustomers: "", value: "" }]);

  // No tiers: one quiet button, not an empty section.
  if (rows.length === 0) {
    return (
      <div>
        <Button type="button" variant="ghost" size="sm" className="-ml-2 cursor-pointer text-muted-foreground" onClick={add}>
          <Plus data-icon="inline-start" /> Add a tier
        </Button>
      </div>
    );
  }

  return (
    <Field label={<Term tip="A higher commission once an affiliate has this many paying customers.">Tiers</Term>}>
      <div className="flex flex-col gap-2">
        {rows.map((row, i) => (
          <div key={row.key} className="flex items-center gap-2 text-sm">
            <span className="shrink-0 text-muted-foreground">From</span>
            <Input
              name="tierCustomers"
              type="number"
              min="1"
              step="1"
              value={row.minCustomers}
              onChange={(e) => update(row.key, { minCustomers: e.target.value })}
              aria-label={`Tier ${i + 1} paying customers`}
              required
              className={NUMBER}
            />
            <span className="shrink-0 text-muted-foreground">customers</span>
            <Input
              name="tierValue"
              type="number"
              min="0.01"
              step="0.01"
              value={row.value}
              onChange={(e) => update(row.key, { value: e.target.value })}
              aria-label={`Tier ${i + 1} commission`}
              required
              className="w-24 tabular-nums"
            />
            <span className="shrink-0 text-muted-foreground">{unit}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="ml-auto cursor-pointer"
              aria-label={`Remove tier ${i + 1}`}
              onClick={() => setRows(rows.filter((r) => r.key !== row.key))}
            >
              <X />
            </Button>
          </div>
        ))}
        {rows.length < MAX_TIERS && (
          <div>
            <Button
              type="button"
              variant="outline"
              className="cursor-pointer"
              onClick={add}
            >
              <Plus data-icon="inline-start" /> Add a tier
            </Button>
          </div>
        )}
      </div>
    </Field>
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
