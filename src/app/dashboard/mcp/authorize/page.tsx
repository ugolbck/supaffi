import { requireOwner } from "@/app/requireOwner";
import { checkAuthorizeRequest } from "@/lib/oauth";
import { Page, PageTitle, Section } from "@/components/dashboard/Page";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { AccessChoice } from "./AccessChoice";
import { answerAction } from "./authorizeActions";

const PARAMS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope"] as const;

/** Where an AI assistant sends the Owner to approve it (OAuth). */
export default async function AuthorizePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireOwner();
  const query = await searchParams;
  const params: Record<string, string> = {};
  for (const name of PARAMS) {
    const value = query[name];
    if (typeof value === "string") params[name] = value;
  }

  // Shown here rather than sent back: opening this page never redirects
  // anywhere. Only the Owner's answer does.
  const checked = checkAuthorizeRequest(params);
  if (!("request" in checked)) {
    return (
      <Page>
        <PageTitle title="Connect an assistant" />
        <Section>
          <div className="flex flex-col items-start gap-4">
            <p className="text-sm">{"fatal" in checked ? checked.fatal : "This request is incomplete. Start connecting again from the assistant."}</p>
            <Button variant="secondary" className="cursor-pointer" render={<Link href="/dashboard/mcp" />}>
              Back to MCP server
            </Button>
          </div>
        </Section>
      </Page>
    );
  }

  const { request } = checked;
  return (
    <Page>
      <PageTitle title="Connect an assistant to Supaffi?" />
      <Section>
        <form action={answerAction.bind(null, params)} className="flex max-w-xl flex-col gap-5">
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
            <dt className="text-muted-foreground">App</dt>
            <dd className="font-medium break-all">{request.client.name}</dd>
            <dt className="text-muted-foreground">Returns to</dt>
            <dd className="font-medium break-all">{request.redirectUri}</dd>
            <dt className="text-muted-foreground">Gets access to</dt>
            <dd>Every product on this account</dd>
          </dl>
          <p className="text-sm">Allow only if you started this connection yourself, from the assistant at that address.</p>
          <AccessChoice defaultValue="read" />
          <div className="flex gap-2">
            <Button type="submit" name="answer" value="allow" className="cursor-pointer">
              Allow
            </Button>
            <Button type="submit" name="answer" value="deny" variant="secondary" className="cursor-pointer">
              Deny
            </Button>
          </div>
        </form>
      </Section>
    </Page>
  );
}
