import { redirect } from "next/navigation";
import { setAffiliatePassword } from "./setAffiliatePassword";
import { CenteredShell } from "@/components/CenteredShell";
import { merchantOnHost } from "@/app/affiliates/merchantOnHost";
import { requestHost } from "@/lib/requestHost";
import { productHasEmail } from "@/lib/mail";
import { affiliateResetLinkEmail } from "@/lib/affiliatePassword";
import { SetPasswordForm } from "./SetPasswordForm";

/**
 * Where a password link the Owner copied lands. Opening it changes nothing:
 * the link is only spent when the form is submitted, so a chat app or mail
 * scanner previewing it cannot use it up.
 */
export default async function AffiliatePasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[] }>;
}) {
  const { token } = await searchParams;
  if (typeof token !== "string" || !token) redirect("/affiliates/login");
  const host = await requestHost();
  const merchant = await merchantOnHost(host);
  const canReset = merchant ? await productHasEmail(merchant.id) : false;
  const email = merchant ? await affiliateResetLinkEmail(token, merchant.id) : null;

  return (
    <CenteredShell>
      <SetPasswordForm
        action={setAffiliatePassword.bind(null, token)}
        canReset={canReset}
        email={email}
        merchantName={merchant?.name ?? "the program owner"}
      />
    </CenteredShell>
  );
}
