import Link from "next/link";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Coins } from "lucide-react";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ClearFiltersButton } from "@/components/dashboard/ClearFiltersButton";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { cn } from "@/lib/utils";
import { Term } from "@/components/Term";
import type { CommissionStatus } from "@/lib/commission";

/**
 * The ledger. Every commission, whatever state it is in, one row each.
 *
 * A row is a link to `?commission=<id>` with the current tab and filters kept,
 * so reading one is a navigation the back button undoes and a URL that can be
 * sent to somebody else. The actions moved into that sheet: they used to sit
 * in the row, which meant the table had to be a client component holding a
 * selection, and paying was a thing you did without ever reading the sale.
 */

export type LedgerRow = {
  id: string;
  /** Already carries its currency, since amounts are never converted. */
  amount: string;
  status: CommissionStatus;
  affiliateName: string | null;
  affiliateEmail: string;
  /** A refund adjustment row an older version wrote. None are written any more. */
  isAdjustment: boolean;
  /** Formatted on the server, so the row and the sheet read the same date. */
  createdLabel: string;
  stateLabel: string;
  /** What the customer paid, with its currency. The Stripe reference is in the sheet. */
  sale: string | null;
  /** What the commission was computed on, when its program takes off payment fees. */
  earnedOn?: string | null;
  /** The list URL with this commission selected. */
  href: string;
};


export function CommissionTable({
  rows,
  selectedId,
  filtered,
  tabbed = false,
  trackingHref = null,
}: {
  rows: LedgerRow[];
  /** The commission the sheet is open on, if any. */
  selectedId: string | null;
  /** Whether a filter is narrowing the view, which changes what empty means. */
  filtered: boolean;
  /** Whether a tab other than All is open. */
  tabbed?: boolean;
  /** The Tracking page, while no sale has confirmed tracking works. */
  trackingHref?: string | null;
}) {
  if (rows.length === 0) {
    // The card is flush, so an empty state brings the padding the rows carry.
    return (
      <div className="flex h-full flex-col">
        {filtered ? (
          <EmptyState icon={<Coins />} title="Nothing matches" action={<ClearFiltersButton keep={["status"]} />} />
        ) : tabbed ? (
          <EmptyState icon={<Coins />} title="Nothing here" />
        ) : (
          <EmptyState
            icon={<Coins />}
            title="No commissions yet"
            action={
              trackingHref && (
                <Button variant="outline" size="sm" className="cursor-pointer" render={<Link href={trackingHref} />}>
                  Check tracking
                </Button>
              )
            }
          />
        )}
      </div>
    );
  }

  return (
    <Table>
      {/* The header band, hairline dividers and row padding mirror TaskCard's
          neutral bands: a header row introduces the rows under it rather than
          blending into them. */}
      <TableHeader className="sticky top-0 z-10 bg-neutral-100">
        <TableRow className="border-neutral-200 hover:bg-transparent">
          <TableHead className="h-9 text-[13px] font-medium text-neutral-700">Date</TableHead>
          <TableHead className="h-9 text-[13px] font-medium text-neutral-700">Name</TableHead>
          <TableHead className="h-9 text-right text-[13px] font-medium text-neutral-700">
            Amount
          </TableHead>
          <TableHead className="h-9 text-[13px] font-medium text-neutral-700">Status</TableHead>
          <TableHead className="h-9 text-[13px] font-medium text-neutral-700">Detail</TableHead>
          <TableHead className="h-9 text-right text-[13px] font-medium text-neutral-700">
            Sale
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody className="divide-y divide-neutral-200">
        {rows.map((row) => {
          const voided = row.status === "VOIDED";
          return (
            <TableRow
              key={row.id}
              data-state={row.id === selectedId ? "selected" : undefined}
              className={cn(
                "relative border-neutral-200 hover:bg-neutral-50 data-[state=selected]:bg-accent-50",
                // Muted throughout, not only on the badge: a cancelled sale is
                // the least important row on the screen and should read that
                // way before the eye reaches the status column.
                voided && "text-muted-foreground"
              )}
            >
              <TableCell className="whitespace-nowrap tabular-nums text-muted-foreground">
                {/* One link, stretched over the row by its own overlay: a table
                    row cannot be an anchor, and a click handler would put the
                    whole ledger back on the client. */}
                <Link href={row.href} className="cursor-pointer after:absolute after:inset-0">
                  {row.createdLabel}
                </Link>
              </TableCell>
              <TableCell className="max-w-48">
                <span className="block truncate font-medium">
                  {row.affiliateName ?? row.affiliateEmail}
                </span>
              </TableCell>
              <TableCell className="text-right">
                {/* The heaviest thing in the row: this page's whole subject
                    is money, and the currency is carried once, on the figure
                    itself, never repeated per line. */}
                <span
                  className={cn(
                    "text-[15px] font-medium whitespace-nowrap tabular-nums",
                    row.isAdjustment && "text-destructive",
                    !row.isAdjustment && !voided && "text-neutral-900"
                  )}
                >
                  {row.amount}
                </span>
              </TableCell>
              <TableCell className="py-3">
                <StatusBadge status={row.status} />
              </TableCell>
              <TableCell className="max-w-56">
                <span className="block truncate text-sm text-muted-foreground">{row.stateLabel}</span>
              </TableCell>
              <TableCell className="text-right whitespace-nowrap text-muted-foreground tabular-nums">
                {row.sale && row.earnedOn ? <Term tip={`Earned on ${row.earnedOn}.`}>{row.sale}</Term> : (row.sale ?? "")}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
