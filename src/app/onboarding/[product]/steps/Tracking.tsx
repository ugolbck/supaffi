import Link from "next/link";
import { Button } from "@/components/ui/button";
import { SetDomainFirst } from "@/components/SetDomainFirst";
import { CheckList } from "@/components/onboarding/CheckList";
import { checkState, siteUnreachable, trackingPending } from "@/components/onboarding/checkRows";
import { CodeBlock } from "@/components/onboarding/CodeBlock";
import { StepShell, StepLabel } from "@/components/onboarding/StepShell";
import { TaskCard, TaskCardSection } from "@/components/onboarding/TaskCard";
import { trackingScriptPrompt, checkoutPrompt } from "@/lib/integrationPrompt";
import { checkoutGuideFor } from "@/lib/checkoutGuide";
import { displayStep, siteHost, stepPath } from "@/lib/onboarding";
import { isLocalDomain, originFor } from "@/lib/url";
import { isDevInstance } from "@/lib/instanceMode";
import { runProductChecks } from "@/lib/checks/product";
import { FinishedModal } from "@/components/onboarding/FinishedModal";
import { listProgramsForMerchant } from "@/lib/program";
import { AutoRefresh } from "../../AutoRefresh";
import { finishOnboardingAction, recheckAction } from "../actions";
import type { Ctx } from "../checks";

export async function Tracking({ ctx }: { ctx: Ctx }) {
  const { merchant, checks } = ctx;
  const product = { id: merchant.id, slug: merchant.slug };
  // originFor, not a hardcoded https, so the snippet is a working URL on a
  // local instance too.
  const scriptTag = merchant.domain ? `<script src="${originFor(merchant.domain)}/track.js" async></script>` : null;
  const guide = checkoutGuideFor(merchant.paymentProvider);
  const site = siteHost(merchant.websiteUrl);
  const found = checks.tracking.script.ok;
  const unreachable = !found && siteUnreachable(checks.tracking.script.detail);
  // Finishing happens on this screen, so the reward does too. The step stays
  // rendered behind the glass rather than being replaced by a new page.
  const program = ctx.onboardingCompletedAt
    ? (await listProgramsForMerchant(ctx.ownerId, merchant.id)).find((p) => p.signupOpen)
    : undefined;
  // The signup link only works once the subdomain answers. Read for real
  // here, not from the step's background lights, which can still be blank
  // right after Finish. HTTPS answering is what matters: a proxied record
  // (Cloudflare) never resolves to this server's own address.
  const dnsUnavailable = isDevInstance() || isLocalDomain(merchant.domain);
  const dns = program && merchant.domain && !dnsUnavailable ? (await runProductChecks(ctx.ownerId, merchant.id)).dns : null;
  const subdomainLive = !dns || (dns.https.ok && dns.certificate.ok);

  return (
    <StepShell
      step={displayStep("tracking")}
      title="Put the tracking script on your site"
      lede="Paste this in the head of every page an affiliate link can land on."
      action={
        <form action={finishOnboardingAction.bind(null, { id: merchant.id, slug: merchant.slug })}>
          <Button type="submit" size="lg">
            Finish
          </Button>
        </form>
      }
    >
      <AutoRefresh active={!found} />
      {scriptTag ? (
        <CodeBlock
          title="Tracking script"
          code={scriptTag}
          prompt={trackingScriptPrompt({ websiteUrl: merchant.websiteUrl, scriptTag })}
        />
      ) : (
        <SetDomainFirst slug={merchant.slug} />
      )}
      <TaskCard>
        <TaskCardSection sunken>
          <CheckList
            rows={[
              {
                id: "script",
                state: checkState(checks.tracking.script, trackingPending),
                pending: `Looking for the script on ${site}`,
                passed: `Script is live on ${site}`,
                failed: unreachable ? "Can't load your site" : checks.tracking.script.detail,
                hint: unreachable ? undefined : "Paste the script above into the page, then check again.",
                action: unreachable ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="cursor-pointer"
                    render={<Link href={stepPath(merchant.slug, "product")} />}
                  >
                    Edit website
                  </Button>
                ) : undefined,
              },
            ]}
            onRecheck={recheckAction.bind(null, product, "tracking")}
          />
        </TaskCardSection>
      </TaskCard>

      <StepLabel>{guide.then}</StepLabel>
      <StepLabel>{guide.hosted}</StepLabel>
      <CodeBlock title="Checkout session" code={guide.snippet} prompt={checkoutPrompt({ guide })} />
      {program && merchant.domain && (
        <FinishedModal
          link={`${originFor(merchant.domain)}/affiliates/signup/${program.slug}`}
          dashboardHref={`/dashboard/products/${merchant.slug}`}
          subdomainHref={subdomainLive ? undefined : stepPath(merchant.slug, "subdomain")}
        />
      )}
    </StepShell>
  );
}
