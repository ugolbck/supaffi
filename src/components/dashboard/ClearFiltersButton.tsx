"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";

/**
 * The way out of an empty filtered list: the same page with every filter
 * dropped. `keep` names the parameters that are not filters, like a tab.
 */
export function ClearFiltersButton({ keep = [] }: { keep?: string[] }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const params = new URLSearchParams();
  for (const name of keep) {
    const value = searchParams.get(name);
    if (value) params.set(name, value);
  }
  const search = params.toString();
  return (
    <Button
      variant="outline"
      size="sm"
      className="cursor-pointer"
      render={<Link href={search ? `${pathname}?${search}` : pathname} />}
    >
      Clear filters
    </Button>
  );
}
