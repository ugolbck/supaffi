import { notFound, redirect } from "next/navigation";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CenteredShell } from "@/components/CenteredShell";
import { requestHost } from "@/lib/requestHost";
import { productOnHost } from "../merchantOnHost";

/** Where every affiliate page and action sends a visitor while the product is not served. */
export default async function ProgramPausedPage() {
  const { merchant, served } = await productOnHost(await requestHost());
  if (!merchant) notFound();
  if (served) redirect("/affiliates");

  return (
    <CenteredShell>
      <Card>
        <CardHeader>
          <CardTitle className="text-xl">The {merchant.name} affiliate program is paused</CardTitle>
          <CardDescription>
            For questions about your earnings, contact {merchant.name} through{" "}
            <a href={merchant.websiteUrl} className="cursor-pointer underline">
              their website
            </a>
            .
          </CardDescription>
        </CardHeader>
      </Card>
    </CenteredShell>
  );
}
