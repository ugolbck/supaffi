import Link from "next/link";
import type { ReactNode } from "react";
import { Users } from "lucide-react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ClearFiltersButton } from "@/components/dashboard/ClearFiltersButton";
import { Badge } from "@/components/ui/badge";
import { Decision } from "./Decision";

/**
 * The list. A row is a link to `?affiliate=<id>` with the current filters kept,
 * so reading one is a navigation the back button undoes and a URL that can be
 * sent to somebody else. Nothing here is stateful, which is why this renders on
 * the server.
 */

export type AffiliateRowView = {
  id: string;
  name: string | null;
  email: string;
  referralCode: string;
  /** An application waiting for an answer, or declined, has no figures yet. */
  status: "PENDING" | "ACTIVE" | "DECLINED";
  programName: string;
  clicks: number;
  conversions: number;
  earned: string;
  earnedHint: string | null;
  /** Already carries its percent sign. */
  rate: string;
  rateIsOverride: boolean;
  /**
   * "8/11": still paying of all referred, from referralCounts (Task A5) batched on the page
   * that builds this row. Null when none of the affiliate's referrals was made
   * under a recurring program, or when nobody has converted yet.
   */
  retention: string | null;
  /** Formatted on the server, so the row and the sheet read the same date. */
  joined: string;
  /** The list URL with this affiliate selected. */
  href: string;
};

export function AffiliateTable({
  rows,
  selectedId,
  filtered,
  emptyAction,
  product,
}: {
  rows: AffiliateRowView[];
  product: { id: string; slug: string };
  /** The affiliate the sheet is open on, if any. */
  selectedId: string | null;
  /** Whether a filter is narrowing the view, which changes what empty means. */
  filtered: boolean;
  /** The thing that would fill an empty list, when nothing is filtering it. */
  emptyAction: ReactNode;
}) {
  if (rows.length === 0) {
    // The card is flush, so an empty state brings the padding the rows carry.
    return (
      <div className="flex h-full flex-col">
        {filtered ? (
          <EmptyState icon={<Users />} title="Nothing matches" action={<ClearFiltersButton />} />
        ) : (
          <EmptyState
            icon={<Users />}
            title="No affiliates yet"
            action={emptyAction}
          />
        )}
      </div>
    );
  }

  return (
    <Table>
      <TableHeader className="sticky top-0 z-10 bg-elevated">
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Code</TableHead>
          <TableHead>Program</TableHead>
          <TableHead className="text-right">Clicks</TableHead>
          <TableHead className="text-right">Sales</TableHead>
          <TableHead className="text-right">Earned</TableHead>
          <TableHead className="text-right">Rate</TableHead>
          <TableHead className="text-right">Still paying</TableHead>
          <TableHead className="text-right">Joined</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow
            key={row.id}
            data-state={row.id === selectedId ? "selected" : undefined}
            className="relative"
          >
            <TableCell className="max-w-56">
              {/* One link, stretched over the row by its own overlay: a table
                  row cannot be an anchor, and a click handler would put the
                  whole list back on the client. */}
              <Link
                href={row.href}
                className="flex min-w-0 cursor-pointer flex-col after:absolute after:inset-0"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium">{row.name ?? row.email}</span>
                  {row.status === "PENDING" && <Badge className="bg-status-warning-bg text-status-warning">Waiting</Badge>}
                  {row.status === "DECLINED" && <Badge variant="outline">Declined</Badge>}
                </span>
                {row.name && (
                  <span className="truncate text-xs text-muted-foreground">{row.email}</span>
                )}
              </Link>
            </TableCell>
            <TableCell className="max-w-32">
              <span className="block truncate font-mono text-xs text-muted-foreground">
                {row.referralCode}
              </span>
            </TableCell>
            <TableCell className="max-w-32">
              <span className="block truncate text-sm">{row.programName}</span>
            </TableCell>
            {row.status !== "ACTIVE" ? (
              <TableCell colSpan={6}>
                {/* Above the row's link overlay, so the buttons take the click. */}
                <div className="relative z-10 flex items-center justify-end gap-3">
                  <span className="text-sm text-muted-foreground">Applied {row.joined}</span>
                  <Decision product={product} affiliateId={row.id} status={row.status} />
                </div>
              </TableCell>
            ) : (
            <>
            <TableCell className="text-right tabular-nums">{row.clicks}</TableCell>
            <TableCell className="text-right tabular-nums">{row.conversions}</TableCell>
            <TableCell className="text-right whitespace-nowrap tabular-nums">
              <span className="block">{row.earned}</span>
              {row.earnedHint && (
                <span className="block text-[11px] text-muted-foreground">{row.earnedHint}</span>
              )}
            </TableCell>
            <TableCell className="text-right whitespace-nowrap tabular-nums">
              <span className="inline-flex items-center justify-end gap-1.5">
                {row.rate}
                {row.rateIsOverride && <span className="text-xs text-muted-foreground">custom</span>}
              </span>
            </TableCell>
            <TableCell className="text-right text-sm whitespace-nowrap text-muted-foreground tabular-nums">
              {row.retention}
            </TableCell>
            <TableCell className="text-right text-sm whitespace-nowrap text-muted-foreground tabular-nums">
              {row.joined}
            </TableCell>
            </>
            )}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
