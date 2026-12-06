import { Fragment } from "react";
import { requireOwnerSession } from "@/app/requireOwner";
import { availableUpdate, installedVersion, updateCheckEnabled } from "@/lib/version";
import { Page, PageTitle, Section } from "@/components/dashboard/Page";
import { Term } from "@/components/Term";
import { EmailForm, PasswordForm } from "./AccountForms";
import { getOwnerEmail } from "@/lib/owner";
import { ext } from "@/extensions";
import { staticExt } from "@/extensions/static";

/**
 * The account itself, and the instance it runs on.
 *
 * The instance block is read only. Whether this server checks for releases is
 * a server setting, and nothing here can apply an update: that would mean
 * giving the web app control of Docker on the host. The wireframe's toggle is
 * corrected to a line of status and the environment variable that changes it.
 */

export default async function AccountPage() {
  // Open to an Owner refused by owners.canUse, so the session alone.
  const session = await requireOwnerSession();
  const { ownerId } = session;
  // Saved rather than the session's, so a password manager files a new
  // password under the email the Owner just changed to.
  const email = (await getOwnerEmail(ownerId)) ?? session.email;

  // Answers from the cache and starts a refresh it does not wait for, so a
  // server with no outbound access does not pay for this on every visit.
  const update = availableUpdate();
  const checking = updateCheckEnabled();
  const sections = await ext.account.sections(ownerId);

  return (
    <Page>
      <PageTitle title="Account" />

      <EmailForm email={email} />
      <PasswordForm email={email} />

      {sections.map((section, i) => (
        <Fragment key={i}>{section}</Fragment>
      ))}

      {staticExt.instance.showInfo && (
        <Section title="Version">
          <div className="flex flex-col gap-2 text-sm">
            <div className="flex justify-between">
              <span>Supaffi {installedVersion()}</span>
              {checking && (
                <span className="text-muted-foreground">
                  {update ? (
                    <a
                      className="cursor-pointer underline"
                      href={update.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {update.version} is out
                    </a>
                  ) : (
                    "up to date"
                  )}
                </span>
              )}
            </div>
            <div className="flex justify-between">
              <span>Update check</span>
              <span className="text-muted-foreground">
                {checking ? <Term tip="Set SUPAFFI_UPDATE_CHECK=off on the server to turn it off.">On</Term> : "Off"}
              </span>
            </div>
          </div>
        </Section>
      )}
    </Page>
  );
}
