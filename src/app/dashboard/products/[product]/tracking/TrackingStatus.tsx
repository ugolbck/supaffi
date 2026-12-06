import Link from "next/link";
import { Button } from "@/components/ui/button";
import { SetDomainFirst } from "@/components/SetDomainFirst";
import type { CheckoutGuide } from "@/lib/checkoutGuide";
import { Page, PageTitle, Tiles, Section } from "@/components/dashboard/Page";
import { StatTile } from "@/components/dashboard/StatTile";
import type { CheckResult } from "@/lib/checks/dns";
import { siteUnreachable } from "@/components/onboarding/checkRows";
import { siteHost } from "@/lib/onboarding";
import type { DayPoint } from "@/lib/analytics";
import { CodeBlock } from "@/components/onboarding/CodeBlock";
import { formatDate } from "@/lib/format";

/**
 * Tracking, as a status page: is the script on the site, is anything arriving,
 * and the two snippets to copy again if it is not.
 *
 * The light comes from the shared check cache, which the page refreshes on
 * demand. An owner who has just pasted the tag wants to know whether it took,
 * and clicks only prove it after somebody visits.
 */


export function TrackingStatus({
  merchant,
  script,
  clicks,
  series,
  lastClickAt,
  clickedRecently,
  verifiedAt,
  scriptTag,
  guide,
  scriptPrompt,
  checkoutPromptText,
  checkAgain,
}: {
  merchant: { slug: string; domain: string; websiteUrl: string };
  script: CheckResult;
  clicks: number;
  series: DayPoint[];
  lastClickAt: Date | null;
  /**
   * A click arrived this week. Clicks only come through the script, so this
   * proves it is on the site even when the homepage fetch misses it (a script
   * on landing pages only, or a site that blocks the fetch).
   */
  clickedRecently: boolean;
  verifiedAt: Date | null;
  /** Null while the product has no domain. */
  scriptTag: string | null;
  guide: CheckoutGuide;
  /** The plain text an owner forwards to whoever touches the code. */
  scriptPrompt: string;
  checkoutPromptText: string;
  checkAgain: () => Promise<void>;
}) {
  const live = script.ok || clickedRecently;
  const unreachable = !live && siteUnreachable(script.detail);
  const site = siteHost(merchant.websiteUrl);
  return (
    <Page>
      <PageTitle title="Tracking" />

      <Tiles>
        <StatTile
          label="Script"
          value={live ? "Live" : unreachable ? "Can't load your site" : "Not found"}
          hint={`on ${site}`}
          tone={live ? "success" : "warning"}
        />
        <StatTile
          label="Clicks, 30 days"
          value={String(clicks)}
          series={series.map((d) => d.clicks)}
        />
        <StatTile label="Last click" value={lastClickAt ? formatDate(lastClickAt) : "None yet"} />
        <StatTile label="First sale" value={verifiedAt ? formatDate(verifiedAt) : "Not yet"} />
      </Tiles>

      {unreachable && (
        <Link
          className="w-fit cursor-pointer text-[13px] underline"
          href={`/dashboard/products/${merchant.slug}/settings#websiteUrl`}
        >
          Check the website in Settings
        </Link>
      )}

      <Section title="Script tag">
        <p className="mb-2 text-[13px] text-muted-foreground">
          In the head of every page an affiliate link can land on.
        </p>
        {scriptTag ? (
          <CodeBlock title="Tracking script" code={scriptTag} prompt={scriptPrompt} />
        ) : (
          <SetDomainFirst slug={merchant.slug} />
        )}
      </Section>

      {/* The longer of the two snippets, and the only thing on this page tall
          enough to push the buttons under it off an 800px screen: it scrolls
          inside its own card so the page never does. */}
      <Section title="Checkout" scroll>
        <p className="mb-2 shrink-0 text-[13px] text-muted-foreground">{guide.where}</p>
        <p className="mb-2 shrink-0 text-[13px] text-muted-foreground">{guide.hosted}</p>
        <CodeBlock title="Checkout session" code={guide.snippet} prompt={checkoutPromptText} />
      </Section>

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <form action={checkAgain}>
          <Button type="submit" size="sm" variant="secondary" className="cursor-pointer">
            Check the site again
          </Button>
        </form>
      </div>
    </Page>
  );
}
