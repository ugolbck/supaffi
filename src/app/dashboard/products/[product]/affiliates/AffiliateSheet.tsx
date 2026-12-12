"use client";

import { useState, useTransition, type ReactNode } from "react";
import { SetDomainFirst } from "@/components/SetDomainFirst";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CopyLinkButton } from "@/components/CopyLinkButton";
import { originFor } from "@/lib/url";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { CommissionStatus } from "@/lib/commission";
import { cn } from "@/lib/utils";
import { promoCodeInput } from "@/lib/promoCodeInput";
import {
  addPromoCodeAction,
  changeProgramAction,
  createPasswordLinkAction,
  issuePromoCodeAction,
  setCustomRateAction,
  turnOffPromoCodeAction,
  type PromoCodeActionError,
} from "./affiliateActions";
import { Decision } from "./Decision";

/**
 * Everything about one affiliate, in one place, without leaving the list.
 *
 * The list selects with `?affiliate=<id>` and the panel is rendered on the
 * server from that, so there is no client copy of an affiliate to keep in step
 * with a write. Closing is a navigation back to the list, which is why the URL
 * it returns to arrives as a prop: the filters and the page were already in it.
 */

export type SheetAffiliate = {
  id: string;
  name: string | null;
  email: string;
  status: "PENDING" | "ACTIVE" | "DECLINED";
  joinedAt: string;
  programId: string;
  programName: string;
  /** Without the percent sign. */
  rate: string;
  rateIsOverride: boolean;
  payoutDetails: string | null;
  hasPassword: boolean;
  links: { url: string; clicks: number }[];
  /** Live ones first, then turned off ones. `earned` already formatted, like the commission amounts below. */
  promoCodes: { id: string; code: string; issued: boolean; off: boolean; discountLabel: string | null; sales: number; earned: string }[];
  /** The product has email on, so the affiliate resets their own password. */
  canEmail: boolean;
  /** Set when the affiliate has no code and their program has a discount to make one from. */
  codeToIssue: { suggested: string; discountLabel: string } | null;
  /** The payment provider the codes live in, or null when it has no promo codes. */
  promoProvider: string | null;
  commissions: { id: string; date: string; amount: string; status: CommissionStatus }[];
};

export function AffiliateSheet({
  affiliate,
  productDomain,
  programs,
  product,
  listHref,
}: {
  affiliate: SheetAffiliate;
  /** The product's affiliate domain, where a password link has to be opened. */
  productDomain: string;
  programs: { id: string; name: string }[];
  product: { id: string; slug: string };
  listHref: string;
}) {
  const router = useRouter();
  const [changingProgram, startProgramChange] = useTransition();
  // Controlled, so a save that fails can put the saved program back.
  const [programId, setProgramId] = useState(affiliate.programId);
  const [programError, setProgramError] = useState("");
  // Another affiliate, or a save that landed: the select follows the server.
  const savedProgram = `${affiliate.id}:${affiliate.programId}`;
  const [shownProgram, setShownProgram] = useState(savedProgram);
  if (shownProgram !== savedProgram) {
    setShownProgram(savedProgram);
    setProgramId(affiliate.programId);
    setProgramError("");
  }
  // The trigger shows a program name rather than the cuid it saves.
  const programNames = Object.fromEntries(programs.map((p) => [p.id, p.name]));

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) router.push(listHref);
      }}
    >
      <SheetContent className="w-[420px] overflow-y-auto data-[side=right]:sm:max-w-[420px]">
        <SheetHeader className="pr-12">
          <SheetTitle className="truncate">{affiliate.name ?? affiliate.email}</SheetTitle>
          <SheetDescription className="truncate">
            {affiliate.email} · joined {affiliate.joinedAt}
          </SheetDescription>
        </SheetHeader>

        <div className="flex flex-col gap-6 px-4 pb-4">
          {affiliate.status !== "ACTIVE" && (
            <div className="flex flex-col gap-3 rounded-(--radius) border border-status-warning/30 bg-status-warning-bg px-4 py-3.5">
              <p className="text-sm font-medium text-neutral-900">
                {affiliate.status === "PENDING"
                  ? "Waiting for your approval. Their link records nothing until then."
                  : "You declined this application."}
              </p>
              <Decision product={product} affiliateId={affiliate.id} status={affiliate.status} />
            </div>
          )}
          <Field title="Program">
            {/* Saved on pick: one choice, nothing else to fill in first. */}
            <Select
              items={programNames}
              value={programId}
              disabled={changingProgram}
              onValueChange={(value) => {
                if (typeof value !== "string" || value === programId) return;
                const previous = programId;
                setProgramId(value);
                setProgramError("");
                const form = new FormData();
                form.set("programId", value);
                startProgramChange(async () => {
                  try {
                    await changeProgramAction(product, affiliate.id, form);
                  } catch {
                    setProgramId(previous);
                    setProgramError("Could not change the program. Try again.");
                  }
                });
              }}
            >
              <SelectTrigger className="w-full min-w-0 cursor-pointer data-[size=default]:h-9" aria-label="Program">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {programs.map((p) => (
                  <SelectItem key={p.id} value={p.id} className="cursor-pointer">
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {programError && (
              <p role="alert" className="text-xs text-status-danger">
                {programError}
              </p>
            )}
          </Field>

          <Field
            title="Rate"
            value={
              <span className="tabular-nums">
                {affiliate.rate}%{" "}
                <span className="text-muted-foreground">{affiliate.rateIsOverride ? "custom" : "program default"}</span>
              </span>
            }
          >
            <form action={setCustomRateAction.bind(null, product, affiliate.id)} className="flex gap-2">
              <Input
                name="rate"
                type="number"
                min="0.01"
                max="100"
                step="0.01"
                placeholder="Custom rate"
                aria-label="Custom rate"
                className="min-w-0 flex-1"
              />
              <Button type="submit" size="lg" variant="secondary" className="cursor-pointer">
                Set
              </Button>
              {affiliate.rateIsOverride && (
                // Its own field, not an empty `rate`: a submit button sharing
                // the input's name loses to whatever was typed in it, so
                // clearing the override says so instead.
                <Button
                  type="submit"
                  size="lg"
                  variant="ghost"
                  className="cursor-pointer"
                  name="intent"
                  value="default"
                >
                  Use default
                </Button>
              )}
            </form>
          </Field>

          <Field
            title="Pay to"
            value={
              <span className="max-w-60 text-right break-words">
                {affiliate.payoutDetails ?? (
                  <>
                    <span className="text-muted-foreground">Not added yet</span>{" "}
                    <a
                      href={`mailto:${encodeURIComponent(affiliate.email)}?subject=${encodeURIComponent("Your payout details")}`}
                      className="cursor-pointer font-medium underline underline-offset-[3px]"
                    >
                      Ask for details
                    </a>
                  </>
                )}
              </span>
            }
          />

          <PasswordLink
            affiliateId={affiliate.id}
            hasPassword={affiliate.hasPassword}
            canEmail={affiliate.canEmail}
            product={product}
            domain={productDomain}
          />

          <Field title="Links">
            <ul className="flex flex-col gap-1.5 text-sm">
              {affiliate.links.map((l) => (
                <li key={l.url} className="flex items-baseline justify-between gap-3">
                  <code className="truncate font-mono text-xs">{l.url}</code>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {l.clicks} {l.clicks === 1 ? "click" : "clicks"}
                  </span>
                </li>
              ))}
            </ul>
          </Field>

          {affiliate.promoProvider && (
            <PromoCodes
              provider={affiliate.promoProvider}
              affiliateId={affiliate.id}
              codes={affiliate.promoCodes}
              toIssue={affiliate.codeToIssue}
              product={product}
            />
          )}

          <div className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-3">
              <p className="text-sm font-medium">Commissions</p>
              {affiliate.commissions.length > 0 && (
                <Link
                  href={`/dashboard/products/${product.slug}/commissions?affiliate=${affiliate.id}`}
                  className="cursor-pointer text-xs text-muted-foreground underline-offset-[3px] hover:text-foreground hover:underline"
                >
                  View all
                </Link>
              )}
            </div>
            <ul className="flex flex-col gap-1 text-sm">
              {affiliate.commissions.length === 0 && (
                <li className="text-muted-foreground">None yet</li>
              )}
              {affiliate.commissions.map((c) => (
                <li key={c.id} className="flex items-center gap-3">
                  <span className="w-16 text-muted-foreground tabular-nums">{c.date}</span>
                  <span className="flex-1 text-right tabular-nums">{c.amount}</span>
                  <span className="flex w-20 justify-end">
                    <StatusBadge status={c.status} />
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** One part of the panel: a heading, what it holds now, and its controls. */
function Field({ title, value, children }: { title: string; value?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 text-sm">
      <div className="flex items-start justify-between gap-3">
        <p className="font-medium">{title}</p>
        {value}
      </div>
      {children}
    </div>
  );
}

/**
 * A forgotten password, or an affiliate who signed up before passwords
 * existed. With email on, the affiliate resets it from the login page, so the
 * Owner only gets a quiet fallback for an address that does not receive mail.
 * Without it, the Owner makes a one-time link here and sends it themselves.
 * A link made here voids the earlier ones the Owner made.
 */
function PasswordLink({
  affiliateId,
  hasPassword,
  canEmail,
  product,
  domain,
}: {
  affiliateId: string;
  hasPassword: boolean;
  canEmail: boolean;
  product: { id: string; slug: string };
  /** Empty while the product has no domain, and there is no page to link to. */
  domain: string;
}) {
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();

  const createLink = () =>
    startTransition(async () => {
      const result = await createPasswordLinkAction(product, affiliateId);
      if ("error" in result) setError(result.error);
      else setLink(`${originFor(domain)}/affiliates/password?token=${result.token}`);
    });

  return (
    <Field
      title="Password"
      value={hasPassword ? <span>Set</span> : <span className="text-status-warning">Not set yet</span>}
    >
      {link ? (
        <div className="flex gap-2">
          <Input readOnly value={link} className="min-w-0 flex-1 font-mono text-xs" onFocus={(e) => e.target.select()} />
          <CopyLinkButton link={link} size="lg" label="Copy" />
        </div>
      ) : !domain ? (
        <SetDomainFirst slug={product.slug} className="text-xs" />
      ) : canEmail ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto cursor-pointer self-start px-0 text-xs text-muted-foreground hover:text-foreground"
          disabled={pending}
          onClick={createLink}
        >
          Get a password link
        </Button>
      ) : (
        <Button type="button" size="lg" variant="secondary" className="cursor-pointer self-start" disabled={pending} onClick={createLink}>
          Create password link
        </Button>
      )}
      {link && <p className="text-xs text-muted-foreground">Works once, for 3 days.</p>}
      {error && <p className="text-xs text-status-danger">{error}</p>}
    </Field>
  );
}

/**
 * The codes that credit this affiliate, clicked link or not. Making one from
 * the program's discount is the main way in; linking a code that already
 * exists in the payment provider is there for a deal made outside the program.
 */
function PromoCodes({
  provider,
  affiliateId,
  codes,
  toIssue,
  product,
}: {
  provider: string;
  affiliateId: string;
  codes: SheetAffiliate["promoCodes"];
  toIssue: SheetAffiliate["codeToIssue"];
  product: { id: string; slug: string };
}) {
  const [error, setError] = useState<PromoCodeActionError>(null);
  const [linking, setLinking] = useState(false);
  const [turningOff, setTurningOff] = useState<{ id: string; code: string; issued: boolean } | null>(null);
  const [pending, startTransition] = useTransition();
  const run = (write: () => Promise<PromoCodeActionError>) =>
    startTransition(async () => {
      setError(await write());
    });
  const liveCount = codes.filter((c) => !c.off).length;

  return (
    <Field
      title="Promo codes"
      value={toIssue && <span className="truncate text-muted-foreground">{toIssue.discountLabel}</span>}
    >
      {codes.length > 0 && (
        <ul className="flex flex-col divide-y divide-neutral-200 rounded-(--radius) border border-neutral-200">
          {codes.map((c) => (
            <li key={c.id} className="flex min-h-12 items-center gap-3 py-2 pr-1.5 pl-3">
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-2">
                  <code className={cn("truncate font-mono text-[13px] font-medium tracking-wide", c.off && "text-muted-foreground")}>
                    {c.code}
                  </code>
                  {c.off && <Badge className="shrink-0 bg-neutral-100 text-neutral-600">Off</Badge>}
                </span>
                <span className="truncate text-xs text-muted-foreground tabular-nums">
                  {[c.discountLabel, `${c.sales} ${c.sales === 1 ? "sale" : "sales"}`, c.earned].filter(Boolean).join(" · ")}
                </span>
              </div>
              {!c.off && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="shrink-0 cursor-pointer text-muted-foreground hover:text-status-danger"
                  disabled={pending}
                  onClick={() => setTurningOff({ id: c.id, code: c.code, issued: c.issued })}
                >
                  Turn off
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {toIssue && (
        <CodeForm
          key={`issue-${codes.length}-${toIssue.suggested}`}
          initial={toIssue.suggested}
          submitLabel="Create code"
          ariaLabel="New promo code"
          pending={pending}
          normalize={promoCodeInput}
          onEdit={() => setError(null)}
          onSubmit={(code) => run(() => issuePromoCodeAction(product, affiliateId, code))}
        />
      )}

      {/* An empty section with nothing to make a code from: linking one is
          the only way in, so it is shown as such. */}
      {linking || (liveCount === 0 && !toIssue) ? (
        <CodeForm
          key={`link-${codes.length}`}
          initial=""
          placeholder={`Existing ${provider} code`}
          submitLabel="Add"
          ariaLabel={`Existing ${provider} promo code`}
          pending={pending}
          onEdit={() => setError(null)}
          onSubmit={(code) => run(() => addPromoCodeAction(product, affiliateId, code))}
        />
      ) : (
        <button
          type="button"
          className="cursor-pointer self-start text-xs text-muted-foreground underline-offset-[3px] hover:text-foreground hover:underline"
          onClick={() => setLinking(true)}
        >
          Use an existing code
        </button>
      )}

      {error && (
        <p role="alert" className="text-xs text-status-danger">
          {error.error}
          {error.keyLacksPermission && (
            <>
              {" "}
              <Link
                href={`/dashboard/products/${product.slug}/settings?replace=payment-key`}
                className="cursor-pointer font-medium underline underline-offset-[3px]"
              >
                Update key
              </Link>
            </>
          )}
        </p>
      )}

      <AlertDialog
        open={turningOff !== null}
        onOpenChange={(next) => {
          if (!next) setTurningOff(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Turn off {turningOff?.code}?</AlertDialogTitle>
            <AlertDialogDescription>
              {turningOff?.issued ? "Customers can no longer use it." : `It stops earning. It stays active in ${provider}.`} Its sales stay
              counted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="cursor-pointer" disabled={pending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              className="cursor-pointer"
              disabled={pending}
              onClick={() => {
                const target = turningOff;
                if (!target) return;
                startTransition(async () => {
                  const result = await turnOffPromoCodeAction(product, affiliateId, target.id);
                  setError(result);
                  setTurningOff(null);
                });
              }}
            >
              Turn off
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Field>
  );
}

/** One code field and its button, on the panel's control height. */
function CodeForm({
  initial,
  placeholder,
  submitLabel,
  ariaLabel,
  pending,
  normalize = (value) => value,
  onEdit,
  onSubmit,
}: {
  initial: string;
  placeholder?: string;
  submitLabel: string;
  ariaLabel: string;
  pending: boolean;
  normalize?: (value: string) => string;
  onEdit: () => void;
  onSubmit: (code: string) => void;
}) {
  const [code, setCode] = useState(initial);
  return (
    <form
      className="flex gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(code);
      }}
    >
      <Input
        value={code}
        onChange={(e) => {
          setCode(normalize(e.target.value));
          onEdit();
        }}
        placeholder={placeholder}
        aria-label={ariaLabel}
        spellCheck={false}
        autoComplete="off"
        className="min-w-0 flex-1 font-mono tracking-wide"
      />
      <Button type="submit" size="lg" variant="secondary" className="cursor-pointer" disabled={pending || code.trim() === ""}>
        {submitLabel}
      </Button>
    </form>
  );
}
