import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { requestHost } from "@/lib/requestHost";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { CenteredShell } from "@/components/CenteredShell";
import { merchantOnHost } from "../merchantOnHost";
import { signOutAffiliate } from "../dashboard/signOutAffiliate";

/**
 * Where an affiliate who is not approved lands after signing in: waiting for
 * the Owner, or declined. Nothing here reads or writes anything else, so a
 * waiting affiliate has no link to copy and no code to claim.
 */
export default async function AffiliateApplicationPage() {
  const merchant = await merchantOnHost(await requestHost());
  if (!merchant) notFound();
  const session = await auth();
  if (!session?.user?.id || session.user.role !== "affiliate") redirect("/affiliates/login");

  const affiliate = await db.affiliate.findUnique({
    where: { id: session.user.id },
    select: { merchantId: true, status: true },
  });
  if (!affiliate || affiliate.merchantId !== merchant.id) redirect("/affiliates/login");
  if (affiliate.status === "ACTIVE") redirect("/affiliates/dashboard");

  const declined = affiliate.status === "DECLINED";
  return (
    <CenteredShell>
      <Card>
        <CardHeader>
          <CardTitle className="text-xl">
            {declined ? "Your application was not accepted" : "Your application is in"}
          </CardTitle>
          <CardDescription>
            {declined
              ? `${merchant.name} decided not to add you to their affiliate program.`
              : `${merchant.name} reviews new affiliates. Your link starts working once you are approved.`}
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <form action={signOutAffiliate}>
            <Button type="submit" variant="outline" className="cursor-pointer">
              Log out
            </Button>
          </form>
        </CardFooter>
      </Card>
    </CenteredShell>
  );
}
