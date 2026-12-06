import { requireOwner } from "@/app/requireOwner";
import { listApiKeys } from "@/lib/apiKey";
import { requestHost } from "@/lib/requestHost";
import { originFor } from "@/lib/url";
import { Page, PageTitle, Section } from "@/components/dashboard/Page";
import { CopyField } from "@/components/onboarding/CodeBlock";
import { KeysTable, NewKeyButton } from "./Keys";
import { SetupTabs } from "./SetupTabs";

/**
 * Where an Owner connects an AI assistant to their account: the MCP address,
 * how each assistant takes it, and the keys that let one in.
 */
export default async function McpServerPage() {
  const ownerId = await requireOwner();
  const keys = await listApiKeys(ownerId);
  const url = `${originFor((await requestHost()) ?? "localhost")}/api/mcp`;

  return (
    <Page>
      <PageTitle title="MCP server" />

      <Section title="Server URL">
        <CopyField value={url} />
      </Section>

      <Section title="Set up">
        <SetupTabs url={url} />
      </Section>

      <Section title="Connections" actions={<NewKeyButton url={url} />} flush>
        <KeysTable
          keys={keys.map((k) => ({
            id: k.id,
            name: k.name,
            prefix: k.prefix,
            canWrite: k.canWrite,
            signedIn: k.signedIn,
            lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
            createdAt: k.createdAt.toISOString(),
          }))}
        />
      </Section>
    </Page>
  );
}
