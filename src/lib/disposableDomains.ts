/**
 * Throwaway email services: an inbox anyone can open with no sign-up, kept
 * for minutes or days. A paying customer has a real address; a sale bought
 * under one of these is how a commission gets farmed with a stolen card that
 * is charged back weeks later, after the payout.
 *
 * Deliberately short and bundled, never fetched: the busiest public services
 * only, taken from the disposable-email-domains project
 * (github.com/disposable-email-domains/disposable-email-domains), which lists
 * thousands. A long list catches more and wrongly holds more, since it drifts
 * into domains real people use. Matched on the exact domain after the @.
 */
export const DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "10minutemail.com",
  "20minutemail.com",
  "33mail.com",
  "emailondeck.com",
  "fakeinbox.com",
  "getairmail.com",
  "getnada.com",
  "guerrillamail.biz",
  "guerrillamail.com",
  "guerrillamail.de",
  "guerrillamail.info",
  "guerrillamail.net",
  "guerrillamail.org",
  "guerrillamailblock.com",
  "harakirimail.com",
  "maildrop.cc",
  "mailinator.com",
  "mailnesia.com",
  "mintemail.com",
  "mohmal.com",
  "mytemp.email",
  "sharklasers.com",
  "spamgourmet.com",
  "temp-mail.org",
  "tempail.com",
  "tempmail.com",
  "tempmailo.com",
  "tempr.email",
  "throwawaymail.com",
  "trashmail.com",
  "yopmail.com",
  "yopmail.fr",
]);

/** Whether an email address is at one of the throwaway services above. */
export function isDisposableEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at < 0) return false;
  return DISPOSABLE_EMAIL_DOMAINS.has(email.slice(at + 1).trim().toLowerCase());
}
