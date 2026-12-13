import { isIP } from "node:net";
import nodemailer from "nodemailer";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { decrypt, encrypt } from "@/lib/crypto";
import { blocksPrivateAddresses, PrivateAddressError, publicAddresses } from "@/lib/outboundAddress";
import { takeFromEach, windowLimit } from "@/lib/rateLimit";
import { staticExt } from "@/extensions/static";

/**
 * A product's own mail server, reached over SMTP. Per product, like its
 * Stripe key: each one has its own domain, and its affiliates should hear
 * from an address on it, which providers only send from once that domain is
 * verified with them. One transport covers every provider an Owner is likely
 * to use (Resend, Brevo, Amazon SES, Postmark, Gmail Workspace all take SMTP),
 * so there is no second way of sending to keep working. Supaffi never sends
 * from the host itself: a VPS sending direct is blocked or lands in spam.
 *
 * Email is off until the Owner saves settings that pass a test send, and
 * nothing is queued while it is off. With mail.platformServer set, a product
 * without its own server sends through that one instead, so its email is on
 * from the start.
 */

export type SmtpSettings = {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
  /**
   * Set when this is mail.platformServer rather than the product's own:
   * replies go to the Owner, and the Owner's limit applies.
   */
  platform?: { ownerId: string; replyTo: string; dailyLimit: number | null };
};

/** mail.platformServer, or null when products send only through their own. */
function platformServer() {
  return staticExt.mail.platformServer;
}

/** What queueing needs to know. No password: that is read only to send. */
export type ProductMail = {
  ownerEmail: string;
  notifyNewAffiliates: boolean;
  notifyNewSales: boolean;
  emailAffiliates: boolean;
};

const MAIL_SELECT = {
  smtpHost: true,
  smtpPort: true,
  smtpUser: true,
  smtpPasswordEnc: true,
  mailFrom: true,
  notifyNewAffiliates: true,
  notifyNewSales: true,
  emailAffiliates: true,
  ownerId: true,
  owner: { select: { email: true } },
} as const;

type MailRow = Prisma.MerchantGetPayload<{ select: typeof MAIL_SELECT }>;

function hasOwnServer(row: MailRow | null): row is MailRow & { smtpHost: string; smtpPort: number; mailFrom: string } {
  return Boolean(row?.smtpHost && row.smtpPort && row.mailFrom);
}

/** Its own server, or the platform's when it has none. */
function isOn(row: MailRow | null): row is MailRow {
  return hasOwnServer(row) || Boolean(row && platformServer());
}

type MerchantReader = { merchant: { findUnique: typeof db.merchant.findUnique } };

/** The product's mail switches and the Owner's address, or null while email is off. */
export async function productMail(merchantId: string, client: MerchantReader = db): Promise<ProductMail | null> {
  const row = await client.merchant.findUnique({ where: { id: merchantId }, select: MAIL_SELECT });
  if (!isOn(row)) return null;
  return {
    ownerEmail: row.owner.email,
    notifyNewAffiliates: row.notifyNewAffiliates,
    notifyNewSales: row.notifyNewSales,
    emailAffiliates: row.emailAffiliates,
  };
}

/**
 * The server to send through, password decrypted, or null while email is off:
 * the product's own, or else the platform's.
 */
export async function smtpSettings(merchantId: string): Promise<SmtpSettings | null> {
  const row = await db.merchant.findUnique({ where: { id: merchantId }, select: MAIL_SELECT });
  if (!isOn(row)) return null;
  if (!hasOwnServer(row)) {
    const { dailyLimitPerOwner, ...server } = platformServer()!;
    return { ...server, platform: { ownerId: row.ownerId, replyTo: row.owner.email, dailyLimit: dailyLimitPerOwner ?? null } };
  }
  return {
    host: row.smtpHost,
    port: row.smtpPort,
    user: row.smtpUser ?? "",
    password: row.smtpPasswordEnc ? decrypt(row.smtpPasswordEnc) : "",
    from: row.mailFrom,
  };
}

/** Whether the product has email on, for the screens that change with it. */
export async function productHasEmail(merchantId: string): Promise<boolean> {
  return isOn(await db.merchant.findUnique({ where: { id: merchantId }, select: MAIL_SELECT }));
}

// Short enough that a test send in the settings answers while the Owner is
// still looking at it, long enough for a slow provider's greeting.
const TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 };

/**
 * `address`, when given, is the one connected to instead of the host's name,
 * already checked. The certificate is still checked against the name.
 */
export function transportFor(settings: SmtpSettings, address?: string) {
  return nodemailer.createTransport({
    host: address ?? settings.host,
    port: settings.port,
    // 465 is TLS from the first byte. Every other port starts in the clear
    // and upgrades with STARTTLS, which nodemailer does whenever the server
    // offers it.
    secure: settings.port === 465,
    // A password never crosses the network in the clear: with one to send,
    // a server that does not offer STARTTLS, or someone stripping it on the
    // way, is refused rather than sent to.
    requireTLS: settings.port !== 465 && Boolean(settings.user),
    auth: settings.user ? { user: settings.user, pass: settings.password } : undefined,
    // Messages are built here from text, never from a path or a URL.
    disableFileAccess: true,
    disableUrlAccess: true,
    ...(address && address !== settings.host ? { tls: { servername: settings.host } } : {}),
    ...TIMEOUTS,
  });
}

/** A display name with nothing in it that could start a new header line. */
export function headerSafe(value: string): string {
  return value.replace(/[\r\n\t"<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

export type OutgoingEmail = {
  to: string;
  fromName: string;
  subject: string;
  text: string;
  html: string;
  /** Where replies go, when not to the address it is sent from. */
  replyTo?: string;
};

const EMAIL = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

/** One plain address, nothing nodemailer could read as a list. */
export function isSingleAddress(value: string): boolean {
  return value.length <= 254 && EMAIL.test(value);
}

/**
 * Sends one email. The platform's server is the operator's own, so it is
 * connected to as named, internal address or not.
 */
export async function sendWith(settings: SmtpSettings, email: OutgoingEmail): Promise<void> {
  if (!isSingleAddress(email.to)) throw Object.assign(new Error("Not a single address"), { code: "EENVELOPE" });
  if (email.replyTo !== undefined && !isSingleAddress(email.replyTo)) {
    throw Object.assign(new Error("Not a single reply address"), { code: "EENVELOPE" });
  }
  const message = {
    from: { name: headerSafe(email.fromName), address: settings.from },
    to: email.to,
    ...(email.replyTo === undefined ? {} : { replyTo: email.replyTo }),
    subject: email.subject.replace(/[\r\n]+/g, " "),
    text: email.text,
    html: email.html,
  };
  if (settings.platform || !blocksPrivateAddresses()) {
    await transportFor(settings).sendMail(message);
    return;
  }
  // Checked once and connected to as checked, so the name cannot be pointed
  // at this server's own network in between. Each address in turn, IPv4
  // first, moving on only when nothing reached the server.
  const addresses = (await publicAddresses(settings.host)).sort((a, b) => isIP(a) - isIP(b));
  for (const [index, address] of addresses.entries()) {
    try {
      await transportFor(settings, address).sendMail(message);
      return;
    } catch (err) {
      if (index === addresses.length - 1 || !failedToConnect(err)) throw err;
    }
  }
}

const NOT_CONNECTED = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL", "EAFNOSUPPORT"]);

/** Whether a send failed before a connection was made, so trying another address cannot send twice. */
function failedToConnect(err: unknown): boolean {
  const { originalCode, timeoutType } = (err ?? {}) as { originalCode?: string; timeoutType?: string };
  return timeoutType === "CONNECT_TIMEOUT" || NOT_CONNECTED.has(originalCode ?? "");
}

/**
 * What went wrong, in words an Owner can act on. nodemailer's own messages
 * carry the server's reply, which is useful in a log and noise on a screen.
 */
export function mailErrorText(err: unknown, settings: Pick<SmtpSettings, "host" | "port" | "platform">): string {
  // The platform's server is not the Owner's to fix, nor theirs to know.
  if (settings.platform) return "The mail server could not send it. Try again later, or use your own mail server.";
  if (err instanceof PrivateAddressError) return "That mail server is on a private network. Use its public address.";
  const { code, responseCode } = (err ?? {}) as { code?: string; responseCode?: number };
  if (code === "EAUTH" || responseCode === 535) return "The mail server refused the username or password. Check them and try again.";
  if (code === "ESOCKET" && /certificate|SSL|TLS/i.test(String((err as Error).message))) {
    return `Could not start a secure connection with ${settings.host}. Check the port.`;
  }
  if (code === "ECONNECTION" || code === "ETIMEDOUT" || code === "ESOCKET" || code === "EDNS") {
    return `Could not reach ${settings.host} on port ${settings.port}. Check the server address and port.`;
  }
  if (code === "EENVELOPE" || responseCode === 550 || responseCode === 553 || responseCode === 554) {
    return "The mail server won't send from that address. Use one your provider allows.";
  }
  return "The email could not be sent. Check the mail settings and send a test.";
}

export type MailSettingsInput = { host: string; port: string; user: string; password: string; from: string };

const HOST = /^[a-z0-9.-]{1,253}$/i;

/** The product, if this Owner has it. Every write below goes through it. */
async function ownedProduct(ownerId: string, merchantId: string) {
  return db.merchant.findFirst({
    where: { id: merchantId, ownerId },
    select: { id: true, name: true, smtpHost: true, smtpUser: true, smtpPasswordEnc: true, owner: { select: { email: true } } },
  });
}

/**
 * Checks the settings by sending a test email to the Owner, and saves them
 * only when it arrives at the server. Settings that cannot send are never
 * saved, so email is either working or off. A blank password keeps the
 * stored one for the same server and account, so editing the address does not
 * mean typing it again.
 */
export async function connectMail(
  ownerId: string,
  merchantId: string,
  input: MailSettingsInput,
  test: (settings: SmtpSettings, to: string, product: string) => Promise<void>
): Promise<{ error: string } | { sentTo: string }> {
  const host = input.host.trim().toLowerCase();
  const port = Number(input.port.trim() || "587");
  const user = input.user.trim();
  const from = input.from.trim().toLowerCase();
  if (!HOST.test(host)) return { error: "Enter the server's address, like smtp.resend.com" };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: "Enter a port between 1 and 65535" };
  if (!isSingleAddress(from)) return { error: "Enter the address emails come from" };

  const product = await ownedProduct(ownerId, merchantId);
  if (!product) return { error: "Product not found" };
  // The stored password is only kept for the server and account it belongs
  // to, never handed to a different one.
  const sameAccount = product.smtpHost === host && (product.smtpUser ?? "") === user;
  if (!input.password && user && !(sameAccount && product.smtpPasswordEnc)) return { error: "Enter the password" };
  const password = input.password || (sameAccount && product.smtpPasswordEnc ? decrypt(product.smtpPasswordEnc) : "");
  const settings = { host, port, user, password, from };

  try {
    await test(settings, product.owner.email, product.name);
  } catch (err) {
    return { error: mailErrorText(err, settings) };
  }

  await db.merchant.update({
    where: { id: product.id },
    data: {
      smtpHost: host,
      smtpPort: port,
      smtpUser: user || null,
      smtpPasswordEnc: password ? encrypt(password) : null,
      mailFrom: from,
      emailFailure: null,
      emailFailedAt: null,
    },
  });
  // Emails held for the platform's daily limit go out now through this one.
  await db.email.updateMany({
    where: { merchantId: product.id, status: "PENDING", lastError: DAILY_LIMIT_ERROR },
    data: { lastError: null, nextAttemptAt: new Date() },
  });
  return { sentTo: product.owner.email };
}

/**
 * Removes the product's own server. Email goes off, and anything still queued
 * is dropped by the worker unsent, unless mail.platformServer is set: then
 * everything goes out through that one instead.
 */
export async function disconnectMail(ownerId: string, merchantId: string): Promise<void> {
  await db.merchant.updateMany({
    where: { id: merchantId, ownerId },
    data: { smtpHost: null, smtpPort: null, smtpUser: null, smtpPasswordEnc: null, mailFrom: null, emailFailure: null, emailFailedAt: null },
  });
}

export const MAIL_SWITCHES = ["notifyNewAffiliates", "notifyNewSales", "emailAffiliates"] as const;
export type MailSwitch = (typeof MAIL_SWITCHES)[number];

export async function setMailSwitch(ownerId: string, merchantId: string, name: MailSwitch, on: boolean): Promise<void> {
  if (!MAIL_SWITCHES.includes(name)) return;
  await db.merchant.updateMany({ where: { id: merchantId, ownerId }, data: { [name]: on } });
}

/**
 * Sends a test to the Owner straight away rather than queued, through the
 * product's server or the platform's. Through the platform's it counts toward
 * the Owner's daily limit like any other email, and is throttled on top.
 */
export async function sendTestEmail(
  ownerId: string,
  merchantId: string,
  test: (settings: SmtpSettings, to: string, product: string) => Promise<void>
): Promise<{ error: string } | { sentTo: string }> {
  const product = await ownedProduct(ownerId, merchantId);
  const settings = product ? await smtpSettings(merchantId) : null;
  if (!product || !settings) return { error: "Connect a mail server first." };
  const to = product.owner.email;
  try {
    if (!settings.platform) {
      await test(settings, to, product.name);
    } else {
      if (!takeFromEach([[testsPerOwner, ownerId]], Date.now())) return { error: "Too many test emails. Try again later." };
      const sent = await sendWithinLimit(
        settings.platform,
        () => test(settings, to, product.name),
        (tx) =>
          tx.email.create({
            data: {
              merchantId,
              dedupeKey: `test:${crypto.randomUUID()}`,
              to,
              fromName: product.name,
              subject: "Test",
              text: "",
              html: "",
              status: "SENT",
              sentAt: new Date(),
              sentByPlatform: true,
            },
          })
      );
      if (!sent) return { error: `Your products reached the limit of ${settings.platform.dailyLimit} emails a day. Try again later.` };
    }
  } catch (err) {
    return { error: mailErrorText(err, settings) };
  }
  await clearMailFailure(merchantId);
  return { sentTo: to };
}

const testsPerOwner = windowLimit({ name: "test-email-owner-hour", windowMs: 60 * 60_000, max: 5, maxTracked: 5000 });

/** Test seam. Never called by application code. */
export function resetTestEmailThrottle(): void {
  testsPerOwner.reset();
}

const DAY_MS = 24 * 60 * 60_000;

/** The sends the Owner's daily limit counts: through the platform's server, in the last 24 hours. */
export function countedSends(ownerId: string) {
  return { sentByPlatform: true, sentAt: { gte: new Date(Date.now() - DAY_MS) }, merchant: { ownerId } } satisfies Prisma.EmailWhereInput;
}

/**
 * One send through the platform's server, under the Owner's daily limit.
 * `record` marks it sent, sentByPlatform set, in the same transaction, and a
 * lock per Owner is held from the count to the record, so workers sending
 * side by side cannot go over the limit between them. False, with nothing
 * sent, when the Owner is at the limit.
 */
export async function sendWithinLimit(
  platform: NonNullable<SmtpSettings["platform"]>,
  send: () => Promise<void>,
  record: (tx: Prisma.TransactionClient) => Promise<unknown>
): Promise<boolean> {
  const limit = platform.dailyLimit;
  if (limit === null) {
    await send();
    await record(db);
    return true;
  }
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`platform-mail:${platform.ownerId}`}, 0))`;
      if ((await tx.email.count({ where: countedSends(platform.ownerId) })) >= limit) return false;
      await send();
      await record(tx);
      return true;
    },
    // Long enough to wait out another worker's send to this Owner, then make its own.
    { timeout: 2 * 60_000 }
  );
}

/** The Owner's daily limit when this product sends through the platform's server, else null. */
export async function platformDailyLimit(merchantId: string): Promise<number | null> {
  const limit = platformServer()?.dailyLimitPerOwner;
  if (!limit) return null;
  const row = await db.merchant.findUnique({ where: { id: merchantId }, select: MAIL_SELECT });
  return row && !hasOwnServer(row) ? limit : null;
}

/** A send that went through: whatever failed before works again. */
export async function clearMailFailure(merchantId: string): Promise<void> {
  await db.merchant.updateMany({ where: { id: merchantId, emailFailure: { not: null } }, data: { emailFailure: null, emailFailedAt: null } });
}

/** Recorded on an email held back by the Owner's daily limit, and how the settings find one. */
export const DAILY_LIMIT_ERROR = "Waiting for the daily sending limit";

type MailStatusCommon = {
  notifyNewAffiliates: boolean;
  notifyNewSales: boolean;
  emailAffiliates: boolean;
  failure: { message: string; at: Date } | null;
};

export type MailStatus =
  | (MailStatusCommon & {
      via: "own";
      host: string;
      port: number;
      user: string;
      from: string;
      /** The platform server's address, which sends once this one is removed; null when none would. */
      fallback: string | null;
    })
  | (MailStatusCommon & {
      via: "platform";
      product: string;
      /** The platform server's address, which emails come from. */
      from: string;
      replyTo: string;
      /** The Owner's daily limit on it, when there is one, and whether emails wait for it now. */
      dailyLimit: number | null;
      waiting: boolean;
    })
  | null;

/** What the product's settings show: no password, ever. */
export async function mailStatus(ownerId: string, merchantId: string): Promise<MailStatus> {
  const row = await db.merchant.findFirst({
    where: { id: merchantId, ownerId },
    select: {
      name: true,
      smtpHost: true,
      smtpPort: true,
      smtpUser: true,
      mailFrom: true,
      notifyNewAffiliates: true,
      notifyNewSales: true,
      emailAffiliates: true,
      emailFailure: true,
      emailFailedAt: true,
      owner: { select: { email: true } },
    },
  });
  if (!row) return null;
  const own = Boolean(row.smtpHost && row.smtpPort && row.mailFrom);
  const platform = platformServer();
  if (!own && !platform) return null;
  const common: MailStatusCommon = {
    notifyNewAffiliates: row.notifyNewAffiliates,
    notifyNewSales: row.notifyNewSales,
    emailAffiliates: row.emailAffiliates,
    failure: row.emailFailure && row.emailFailedAt ? { message: row.emailFailure, at: row.emailFailedAt } : null,
  };
  if (!own) {
    const waiting =
      (await db.email.count({ where: { merchantId, status: { in: ["PENDING", "SENDING"] }, lastError: DAILY_LIMIT_ERROR }, take: 1 })) > 0;
    return {
      via: "platform",
      product: row.name,
      from: platform!.from,
      replyTo: row.owner.email,
      dailyLimit: platform!.dailyLimitPerOwner ?? null,
      waiting,
      ...common,
    };
  }
  return {
    via: "own",
    host: row.smtpHost!,
    port: row.smtpPort!,
    user: row.smtpUser ?? "",
    from: row.mailFrom!,
    fallback: platform?.from ?? null,
    ...common,
  };
}
