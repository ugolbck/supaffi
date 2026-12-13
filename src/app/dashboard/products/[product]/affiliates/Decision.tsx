import { Button } from "@/components/ui/button";
import { decideAffiliateAction } from "./affiliateActions";

/**
 * Approve and Decline for an application. Plain forms, so the list stays a
 * server render. A declined affiliate gets Approve only: a decline can be
 * taken back, an approval cannot.
 */
export function Decision({
  product,
  affiliateId,
  status,
  className,
}: {
  product: { id: string; slug: string };
  affiliateId: string;
  status: "PENDING" | "DECLINED";
  className?: string;
}) {
  return (
    <div className={className ? `flex gap-2 ${className}` : "flex gap-2"}>
      <form action={decideAffiliateAction.bind(null, product, affiliateId, "approve")}>
        <Button type="submit" size="sm" className="cursor-pointer">
          Approve
        </Button>
      </form>
      {status === "PENDING" && (
        <form action={decideAffiliateAction.bind(null, product, affiliateId, "decline")}>
          <Button type="submit" size="sm" variant="secondary" className="cursor-pointer">
            Decline
          </Button>
        </form>
      )}
    </div>
  );
}
