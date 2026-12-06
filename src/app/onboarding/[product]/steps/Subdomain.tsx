import Image from "next/image";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { CheckList } from "@/components/onboarding/CheckList";
import { dnsCheckRows, ownershipCheckRow } from "@/components/onboarding/checkRows";
import { EditableField } from "@/components/onboarding/EditableField";
import { OwnershipRecordTable, OwnershipRecordTitle } from "@/components/onboarding/OwnershipRecord";
import { AddressRecordTable } from "@/components/onboarding/AddressRecord";
import { StepShell } from "@/components/onboarding/StepShell";
import { TaskCard, TaskCardHeader, TaskCardSection } from "@/components/onboarding/TaskCard";
import { detectDnsProvider } from "@/lib/checks/dns";
import { proveDomain } from "@/lib/domainProof";
import { cloudflareDnsRecordsUrl } from "@/lib/dnsProviderLinks";
import { displayStep, dnsZone, nextStep, splitSubdomain, stepPath } from "@/lib/onboarding";
import { isLocalDomain } from "@/lib/url";
import { isDevInstance } from "@/lib/instanceMode";
import { AutoRefresh } from "../../AutoRefresh";
import { recheckAction, updateSubdomainAction } from "../actions";
import type { Ctx } from "../checks";

export async function Subdomain({ ctx }: { ctx: Ctx }) {
  const { merchant, checks } = ctx;
  const product = { id: merchant.id, slug: merchant.slug };
  const next = nextStep("subdomain")!;
  const split = splitSubdomain(merchant.domain, merchant.websiteUrl);
  // Nothing outside can reach a machine on someone's desk, so neither the
  // record nor the checks can ever come good there. That is true whether the
  // product carries a real domain or a local one: what decides is the
  // instance, not the address typed into the product.
  const local = isDevInstance() || isLocalDomain(merchant.domain);
  // No domain: another Owner's claim took it. Only the field, to set a new one.
  const bare = local || !merchant.domain;

  const field = (
    <EditableField
      value={split ? split.prefix : merchant.domain}
      suffix={split?.suffix}
      action={updateSubdomainAction.bind(null, product)}
      label="Subdomain"
      bare
    />
  );

  if (bare) {
    return (
      <StepShell
        step={displayStep("subdomain")}
        title="Choose your affiliate address"
        lede="Affiliates sign up and log in at this address."
        action={
          <Button size="lg" render={<Link href={stepPath(merchant.slug, next)} />}>
            Continue
          </Button>
        }
      >
        <TaskCard>
          <TaskCardSection>{field}</TaskCardSection>
        </TaskCard>
      </StepShell>
    );
  }

  // Looked up on every render, so the page's own polling is what verifies it.
  const [provider, ownership] = await Promise.all([
    detectDnsProvider(merchant.domain),
    proveDomain(ctx.ownerId, merchant.id),
  ]);
  const hostIp = process.env.SUPAFFI_HOST_IP?.trim() || null;
  // Without the server's address there is no record to add yet, which is not
  // something the owner got wrong, so the row waits rather than turning red.
  const dnsRows = dnsCheckRows(checks.dns).map((row) =>
    !hostIp && row.id === "dns" ? { ...row, state: "pending" as const } : row
  );
  const rows = [...(ownership ? [ownershipCheckRow(ownership.result)] : []), ...dnsRows];
  const settled = rows.every((r) => r.state === "ok");

  return (
    <StepShell
      step={displayStep("subdomain")}
      title="Choose your affiliate address"
      lede="Affiliates sign up and log in at this address."
      action={
        <Button size="lg" render={<Link href={stepPath(merchant.slug, next)} />}>
          Continue
        </Button>
      }
    >
      <AutoRefresh active={!settled} />
      <TaskCard>
        <TaskCardSection>{field}</TaskCardSection>
        <TaskCardHeader
          title={provider === "cloudflare" ? "Add this record at Cloudflare" : "Add this record at your DNS provider"}
          action={
            provider === "cloudflare" ? (
              <Button
                variant="secondary"
                size="sm"
                render={<a href={cloudflareDnsRecordsUrl(dnsZone(merchant.domain))} target="_blank" rel="noreferrer" />}
              >
                <Image src="/logos/cloudflare-icon.svg" alt="" width={16} height={16} className="mr-1 size-4" />
                Open Cloudflare
              </Button>
            ) : undefined
          }
        />
        <TaskCardSection>
          <AddressRecordTable domain={merchant.domain} />
        </TaskCardSection>
        {ownership?.record && (
          <>
            <TaskCardHeader title={<OwnershipRecordTitle />} />
            <TaskCardSection>
              <OwnershipRecordTable record={ownership.record} />
            </TaskCardSection>
          </>
        )}
        <TaskCardSection sunken>
          <CheckList rows={rows} onRecheck={recheckAction.bind(null, product, "subdomain")} />
        </TaskCardSection>
      </TaskCard>
    </StepShell>
  );
}
