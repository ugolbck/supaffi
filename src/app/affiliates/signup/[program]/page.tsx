import { notFound } from "next/navigation";
import { merchantOnHost } from "@/app/affiliates/merchantOnHost";
import { requestHost } from "@/lib/requestHost";
import { getClosedProgramName, getDefaultProgramSlug, getProgramForSignup } from "@/lib/program";
import { readProgramInvite } from "@/lib/programInvite";
import { getAffiliateByEmail } from "@/lib/affiliate";
import { productHasEmail } from "@/lib/mail";
import { CenteredShell } from "@/components/CenteredShell";
import { LoginForm } from "@/app/affiliates/login/LoginForm";
import { InviteOnly } from "./InviteOnly";
import { createAffiliateSignup } from "./createAffiliateSignup";
import { SignupScreen } from "./SignupScreen";

export default async function AffiliateSignupPage({
  params,
  searchParams,
}: {
  params: Promise<{ program: string }>;
  searchParams?: Promise<{ invite?: string | string[] }>;
}) {
  const { program: programSlug } = await params;
  const host = await requestHost();
  const merchant = await merchantOnHost(host);
  if (!merchant) notFound();

  // An invite from the Owner opens the program even while its signup is
  // closed, for the email it was sent to.
  const token = (await searchParams)?.invite;
  const invite = typeof token === "string" ? await readProgramInvite(token, merchant.id, programSlug) : null;
  const canReset = await productHasEmail(merchant.id);
  // Someone who already signed up with the invited email has an account to
  // log in to, not a second one to make.
  if (invite && (await getAffiliateByEmail(merchant.id, invite.email))) {
    return (
      <CenteredShell>
        <LoginForm merchantName={merchant.name} canJoin={false} canReset={canReset} />
      </CenteredShell>
    );
  }
  const program = await getProgramForSignup(merchant.id, programSlug, { invited: invite !== null });
  if (!program) {
    const closed = await getClosedProgramName(merchant.id, programSlug);
    if (!closed) notFound();
    return (
      <CenteredShell>
        <InviteOnly
          merchantName={merchant.name}
          expired={typeof token === "string"}
          openProgramSlug={await getDefaultProgramSlug(merchant.id)}
        />
      </CenteredShell>
    );
  }

  const action = createAffiliateSignup.bind(null, programSlug);
  // What the affiliate's link is a link on, not where the signup page itself
  // is hosted: the two domains differ whenever the program runs on its own
  // subdomain.
  const linkHost = merchant.websiteUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "");

  return (
    <main className="flex min-h-dvh items-center bg-background px-4 py-10 sm:px-8">
      <SignupScreen
        merchantName={merchant.name}
        terms={{
          rate: program.defaultCommissionRate,
          durationType: program.commissionDurationType,
          durationMonths: program.commissionDurationMonths,
          fixed: program.reward.kind === "FIXED" ? program.reward : null,
          discount: program.discountLabel,
          tiers: program.tiers,
        }}
        linkHost={linkHost}
        action={action}
        invite={invite && typeof token === "string" ? { token, email: invite.email } : null}
        canReset={canReset}
      />
    </main>
  );
}
