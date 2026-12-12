import Link from "next/link";
import { CalendarDays, Clock, Pencil, TicketPercent, TrendingUp, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyLinkButton } from "@/components/CopyLinkButton";

/**
 * One program, owner-facing.
 *
 * The big number on the right is the one thing an owner scans a list of
 * programs for, so it gets the space. The three small figures under the name
 * are the terms that make two programs with the same rate different. There is
 * no tagline and no monogram: this card is for the person who set the terms,
 * not for the person deciding whether to join.
 */
export function ProgramCard({
  name,
  rate,
  tiers = null,
  duration,
  attributionDays,
  holdingDays,
  affiliateCount,
  affiliatesHref,
  inviteHref,
  discount,
  throughLinks = false,
  signupLink,
  unlinked,
  editHref,
}: {
  name: string;
  /** "20%" or "$10.00". */
  rate: string;
  /** The tiers in one line, "30% from 10 paying customers · 35% from 25". Null: none. */
  tiers?: string | null;
  /** "forever", "for 12 months", "on the first payment". */
  duration: string;
  attributionDays: number;
  holdingDays: number;
  affiliateCount: number;
  /** The Affiliates page filtered to this program. */
  affiliatesHref?: string;
  /** Where an invite-only program's Invite button goes. */
  inviteHref?: string;
  /** What a customer gets with an affiliate's code, "20% off for 3 months". Null: no codes. */
  discount?: string | null;
  /** Whether the discount is applied through affiliate links. */
  throughLinks?: boolean;
  /** Null when the program's signup is closed. */
  signupLink: string | null;
  /** Shown in place of the link when signup is open but there is no address for it. */
  unlinked?: React.ReactNode;
  editHref: string;
}) {
  return (
    <div className="flex flex-col divide-y divide-neutral-200 rounded-(--radius) border border-neutral-300 bg-white">
      <div className="flex items-stretch gap-6 p-5">
        <div className="flex min-w-0 flex-1 flex-col justify-between gap-5">
          <p className="truncate text-[17px] font-medium tracking-tight">{name}</p>
          <dl className="flex divide-x divide-neutral-200">
            <Term icon={<CalendarDays />} value={`${attributionDays} days`} label="Time to buy" first />
            <Term icon={<Clock />} value={`${holdingDays} days`} label="Paid after" />
          </dl>
        </div>
        <div className="flex w-40 shrink-0 flex-col justify-center rounded-(--radius) bg-accent-50 px-4 py-3">
          <span className="text-[13px] font-medium text-accent-700">Commission</span>
          <span className="font-heading text-[34px] leading-none font-medium tracking-tight text-accent-800 tabular-nums">
            {rate}
          </span>
          <span className="mt-1 text-[13px] font-medium text-accent-700">{duration}</span>
        </div>
      </div>
      {tiers && (
        <div className="flex items-center gap-2 px-5 py-3 text-sm text-muted-foreground">
          <TrendingUp className="size-4 shrink-0" />
          <span>{tiers}</span>
        </div>
      )}
      {discount && (
        <div className="flex items-center gap-2 px-5 py-3 text-sm text-muted-foreground">
          <TicketPercent className="size-4 shrink-0" />
          <span>
            Customers get {discount}
            {throughLinks && ", no code needed"}
          </span>
        </div>
      )}
      <div className="flex items-center justify-between gap-4 px-5 py-3">
        {affiliatesHref ? (
          <Link
            href={affiliatesHref}
            className="flex shrink-0 cursor-pointer items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
          >
            <AffiliateCount count={affiliateCount} />
          </Link>
        ) : (
          <span className="flex shrink-0 items-center gap-2 text-sm text-muted-foreground">
            <AffiliateCount count={affiliateCount} />
          </span>
        )}
        <div className="flex shrink-0 items-center gap-1.5">
          {signupLink ? (
            <CopyLinkButton link={signupLink} size="sm" label="Copy signup link" />
          ) : (
            unlinked ??
            (inviteHref ? (
              <Button variant="secondary" size="sm" className="cursor-pointer" render={<Link href={inviteHref} />}>
                Invite
              </Button>
            ) : (
              <span className="px-2 text-sm text-muted-foreground">Invite only</span>
            ))
          )}
          <Button variant="ghost" size="sm" render={<Link href={editHref} />}>
            <Pencil />
            Edit
          </Button>
        </div>
      </div>
    </div>
  );
}

function AffiliateCount({ count }: { count: number }) {
  return (
    <>
      <Users className="size-4" />
      <span className="tabular-nums">{count === 1 ? "1 affiliate" : `${count} affiliates`}</span>
    </>
  );
}

function Term({
  icon,
  value,
  label,
  first = false,
}: {
  icon: React.ReactNode;
  value: string;
  label: string;
  first?: boolean;
}) {
  return (
    <div className={first ? "flex items-center gap-2.5 pr-5" : "flex items-center gap-2.5 px-5"}>
      <span className="flex size-8 shrink-0 items-center justify-center rounded-(--radius) bg-neutral-100 text-neutral-600 [&_svg]:size-4">
        {icon}
      </span>
      <div className="flex flex-col leading-tight">
        <dd className="text-sm font-medium tabular-nums">{value}</dd>
        <dt className="text-xs text-muted-foreground">{label}</dt>
      </div>
    </div>
  );
}
