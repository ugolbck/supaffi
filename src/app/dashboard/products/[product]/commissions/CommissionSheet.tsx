"use client";

import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { cn } from "@/lib/utils";
import type { CommissionStatus } from "@/lib/commission";
import { voidReasonText, flagReasonText, isSelfReferralFlag } from "@/lib/commissionReason";
import { confirmFraudAction, dismissFlagAction, voidAction } from "./commissionActions";

/**
 * One commission in detail, and the one action that fits the state it is in.
 *
 * The list selects with `?commission=<id>` and the panel is rendered on the
 * server from that row, so there is no client copy of a commission to keep in
 * step with a write. Closing is a navigation back to the list, which is why
 * the URL it returns to arrives as a prop: the filters and the page were
 * already in it.
 */

export type SheetCommission = {
  id: string;
  status: CommissionStatus;
  /** Held back from payment by an open dispute. Shown as the status. */
  disputed?: boolean;
  /** Already carries its currency, since amounts are never converted. */
  amount: string;
  /** What this commission was before a partial refund reduced it. Null when unchanged. */
  grossAmount: string | null;
  affiliate: string;
  affiliateEmail: string;
  createdLabel: string;
  payableLabel: string;
  /** When a voided commission was voided. */
  voidedLabel: string | null;
  /** Internal token from the worker or an owner's own note, rendered through voidReasonText. */
  voidReason: string | null;
  /** Internal token from fraud detection, rendered through flagReasonText. */
  flagReason: string | null;
  /** What it is waiting on, or what happened to it. */
  stateLabel: string;
  /** When the click this sale was attributed to happened. Null for a promo code sale. */
  clickLabel: string | null;
  /** The promo code that earned the sale, when no click did. */
  promoCodeLabel?: string | null;
  /** The link that click came through, when it still has one. */
  linkLabel: string | null;
  /** The sale in the payment provider, and where it opens there when it can. */
  reference: { provider: string; href: string | null } | null;
  /** What the customer paid, with its currency. */
  sale?: string | null;
  /** This affiliate's row on Payouts, for a payable commission. */
  payHref?: string | null;
  /** A refund adjustment row an older version wrote. It has no referral to confirm. */
  isAdjustment?: boolean;
  /** The Owner already confirmed this commission's referral as a self referral. */
  selfReferralConfirmed?: boolean;
};

const STATUS_LABELS: Record<CommissionStatus, string> = {
  PENDING: "Pending",
  PAYABLE: "Payable",
  FLAGGED: "To review",
  PAID: "Paid",
  VOIDED: "Cancelled",
};

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="max-w-60 text-right break-words">{children}</span>
    </div>
  );
}

/**
 * Splits one `flagReasonText` evidence entry into its label and its value.
 *
 * The contract with `src/lib/commissionReason.ts`: every entry is
 * `"<one-word label> <value>"`, e.g. `"Buyer sarah@northwind.example"`, and
 * the value never contains a space, so the first space is the split. The copy
 * for a flag lives there and only there, which is why this reads the string
 * apart instead of writing its own words for the two halves.
 */
function splitEvidence(entry: string): { label: string; value: string } {
  const spaceAt = entry.indexOf(" ");
  if (spaceAt <= 0) return { label: "", value: entry };
  return { label: entry.slice(0, spaceAt), value: entry.slice(spaceAt + 1) };
}

/** A labelled amount, half of a before/after pair. */
function Figure({
  label,
  value,
  muted,
}: {
  label: string;
  value: string;
  /** The "before" half of a pair, de-emphasised next to the current figure. */
  muted?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-[11px] font-medium tracking-wide text-neutral-500 uppercase">{label}</span>
      <span
        className={cn(
          "truncate font-mono text-[13px]",
          muted ? "text-neutral-500 line-through" : "font-medium text-neutral-900"
        )}
      >
        {value}
      </span>
    </div>
  );
}

export function CommissionSheet({
  commission,
  product,
  listHref,
}: {
  commission: SheetCommission;
  product: { id: string; slug: string };
  listHref: string;
}) {
  const router = useRouter();

  const flag = commission.status === "FLAGGED" ? flagReasonText(commission.flagReason) : null;
  // The same sentence covers both cases: a void states its cause, and a live
  // row a partial refund reduced states why it shrank.
  const reasonText = voidReasonText(commission.voidReason, "owner");
  const voidCause = commission.status === "VOIDED" ? reasonText : null;
  const reduced = commission.status !== "VOIDED" && commission.grossAmount !== null;
  // Any commission of a referral can confirm it, whatever became of this row:
  // a self referral the checks missed is only spotted later, often after a
  // void or a payout. An adjustment row belongs to no referral of its own.
  const canConfirm = !commission.isAdjustment && !commission.selfReferralConfirmed;
  // Once confirmed, said plainly, unless this row's void cause already says it.
  const confirmedNote =
    !commission.isAdjustment &&
    commission.selfReferralConfirmed === true &&
    !(
      commission.status === "VOIDED" &&
      (commission.voidReason === "confirmed self-referral" || commission.voidReason === "confirmed fraud")
    );
  // A sale held for another reason than a self referral is confirmed as fraud.
  const fraud = flag !== null && !isSelfReferralFlag(commission.flagReason);

  // Loud only where the checks asked for a decision; anywhere else it is a
  // quiet way to report one they missed.
  const confirmForm = (variant: "destructive" | "link") => (
    <ConfirmedForm
      action={confirmFraudAction.bind(null, listHref, product, commission.id)}
      label={variant === "destructive" ? (fraud ? "Confirm fraud" : "Confirm self referral") : "Report self referral"}
      variant={variant}
      title={fraud ? "Confirm fraud?" : "Confirm self referral?"}
      description="Every unpaid commission from this referral is cancelled, and it earns nothing more."
      confirmLabel={fraud ? "Confirm fraud" : "Confirm self referral"}
    />
  );

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) router.push(listHref);
      }}
    >
      {/* A floating panel over the scrim, not a flush edge-to-edge pane: the
          inset, radius and border are what separate it from the page behind
          it, the same "floating panel" treatment the design system gives any
          surface that sits over the canvas rather than in it. */}
      <SheetContent className="w-[420px] gap-0 overflow-y-auto bg-white p-0 shadow-(--shadow-float) data-[side=right]:inset-y-3 data-[side=right]:right-3 data-[side=right]:h-[calc(100%-1.5rem)] data-[side=right]:rounded-(--radius) data-[side=right]:border data-[side=right]:border-neutral-200 data-[side=right]:sm:max-w-[420px]">
        <SheetHeader className="gap-1 border-b border-neutral-200 bg-neutral-50 px-5 py-4 pr-12">
          <SheetTitle className="text-xl font-medium tabular-nums text-neutral-900">
            {commission.amount}
          </SheetTitle>
          <SheetDescription className="truncate">
            {commission.affiliate} · {commission.createdLabel}
          </SheetDescription>
        </SheetHeader>

        <div className="flex flex-col gap-5 px-5 py-5">
          {/* The owner is being asked to accuse someone: the evidence comes
              before the confirm/dismiss controls, never after. */}
          {flag && (
            <div className="flex flex-col gap-3 rounded-(--radius) border border-status-warning/30 bg-status-warning-bg px-4 py-3.5">
              <p className="text-sm font-medium text-neutral-900">{flag.title}</p>
              {flag.evidence.length > 0 && (
                // Stacked, not side by side: these are the exact values the
                // accusation rests on, so they are never shortened. One under
                // the other on a shared left edge also makes the pair easier
                // to compare character by character than two columns would.
                <dl className="flex flex-col gap-2">
                  {flag.evidence.map((entry) => {
                    const { label, value } = splitEvidence(entry);
                    return (
                      <div key={entry} className="flex items-baseline gap-3">
                        <dt className="w-16 shrink-0 text-[11px] font-medium tracking-wide text-neutral-500 uppercase">
                          {label}
                        </dt>
                        <dd className="min-w-0 flex-1 font-mono text-[13px] leading-snug font-medium break-all text-neutral-900">
                          {value}
                        </dd>
                      </div>
                    );
                  })}
                </dl>
              )}
            </div>
          )}

          {voidCause && (
            <div className="flex flex-col gap-0.5 rounded-(--radius) border border-neutral-200 bg-neutral-50 px-4 py-3.5">
              <p className="text-sm text-neutral-900">{voidCause}</p>
              {commission.voidedLabel && (
                <p className="text-[13px] text-muted-foreground">{commission.voidedLabel}</p>
              )}
            </div>
          )}

          {reduced && commission.grossAmount && (
            <div className="flex flex-col gap-3 rounded-(--radius) border border-neutral-200 bg-neutral-50 px-4 py-3.5">
              <p className="text-sm text-neutral-900">{reasonText}</p>
              <div className="grid grid-cols-2 gap-4">
                <Figure label="What it was" value={commission.grossAmount} muted />
                <Figure label="What it is now" value={commission.amount} />
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2">
            <Line label="Affiliate">{commission.affiliateEmail}</Line>
            <Line label="Status">
              {commission.disputed
                ? commission.status === "FLAGGED"
                  ? "To review, disputed"
                  : "Disputed"
                : STATUS_LABELS[commission.status]}
            </Line>
            {commission.status !== "VOIDED" && (
              <Line label="Payable on">{commission.payableLabel}</Line>
            )}
            {commission.reference && (commission.sale || commission.reference.href) && (
              <Line label="Sale">
                {commission.sale && <span className="tabular-nums">{commission.sale}</span>}
                {commission.sale && commission.reference.href && " · "}
                {commission.reference.href && (
                  <a
                    href={commission.reference.href}
                    target="_blank"
                    rel="noreferrer"
                    className="cursor-pointer underline underline-offset-2"
                  >
                    Open in {commission.reference.provider}
                  </a>
                )}
              </Line>
            )}
            {commission.clickLabel && <Line label="Clicked">{commission.clickLabel}</Line>}
            {commission.promoCodeLabel && (
              <Line label="Promo code">
                <span className="font-mono text-xs">{commission.promoCodeLabel}</span>
              </Line>
            )}
            {commission.linkLabel && (
              <Line label="Link">
                <span className="font-mono text-xs">{commission.linkLabel}</span>
              </Line>
            )}
          </div>

          {/* Paid with the rest of the affiliate's balance, on Payouts. */}
          {commission.status === "PAYABLE" && commission.payHref && (
            <Button size="sm" className="cursor-pointer self-start" render={<Link href={commission.payHref} />}>
              Pay on Payouts
            </Button>
          )}

          {commission.status === "PENDING" && (
            // A reason, because a cancelled commission is read months later by
            // somebody asking why an affiliate was not paid for a sale.
            <ConfirmedForm
              action={voidAction.bind(null, listHref, product, commission.id)}
              className="flex flex-col gap-2"
              label="Cancel"
              variant="secondary"
              title="Cancel this commission?"
              description="The affiliate is not paid for this sale."
              confirmLabel="Cancel commission"
              dismissLabel="Keep it"
              layout={(button) => (
                <>
                  <span className="text-sm font-medium">Cancel this commission</span>
                  <div className="flex gap-2">
                    <Input name="reason" placeholder="Reason" aria-label="Reason" maxLength={200} className="flex-1" />
                    {button}
                  </div>
                </>
              )}
            />
          )}

          {commission.status === "FLAGGED" && (
            <div className="flex gap-2">
              {canConfirm && confirmForm("destructive")}
              <form action={dismissFlagAction.bind(null, listHref, product, commission.id)}>
                <Button type="submit" size="sm" variant="secondary" className="cursor-pointer">
                  Approve
                </Button>
              </form>
            </div>
          )}

          {commission.status === "PAID" && (
            <p className="text-sm text-muted-foreground">{commission.stateLabel}</p>
          )}

          {commission.status !== "FLAGGED" && canConfirm && confirmForm("link")}

          {confirmedNote && <p className="text-sm text-muted-foreground">Self referral confirmed</p>}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/**
 * A form whose button asks first. For the two writes in this panel that cannot
 * be taken back: cancelling a commission, and confirming a self referral. The
 * dialog's button submits the form by its id, so what was typed in it goes
 * along.
 */
function ConfirmedForm({
  action,
  label,
  variant,
  title,
  description,
  confirmLabel,
  dismissLabel = "Cancel",
  layout = (button) => button,
  className,
}: {
  action: (formData: FormData) => void | Promise<void>;
  label: string;
  variant: "secondary" | "destructive" | "link";
  title: string;
  description: string;
  confirmLabel: string;
  /** The dialog's way out, when "Cancel" would read as the action itself. */
  dismissLabel?: string;
  /** Where the button goes among the form's own fields. */
  layout?: (button: React.ReactNode) => React.ReactNode;
  className?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [sent, setSent] = useState(false);
  // Set by the dialog's button. Anything else that submits, Enter in the
  // reason field included, opens the dialog instead.
  const confirmed = useRef(false);

  return (
    <form
      id={id}
      action={action}
      onSubmit={(e) => {
        if (!confirmed.current) {
          e.preventDefault();
          setOpen(true);
          return;
        }
        setSent(true);
      }}
      className={className}
    >
      {layout(
        <Button
          type="button"
          size="sm"
          variant={variant}
          className={cn(
            "cursor-pointer",
            variant === "link" && "h-auto self-start px-0 text-xs text-muted-foreground hover:text-foreground"
          )}
          disabled={sent}
          onClick={() => setOpen(true)}
        >
          {label}
        </Button>
      )}
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="cursor-pointer">{dismissLabel}</AlertDialogCancel>
            <AlertDialogAction
              type="submit"
              form={id}
              variant="destructive"
              className="cursor-pointer"
              disabled={sent}
              onClick={() => {
                confirmed.current = true;
                setOpen(false);
              }}
            >
              {confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </form>
  );
}
