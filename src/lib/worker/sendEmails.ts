import { Prisma } from "@prisma/client";
import type { Email } from "@prisma/client";
import { db } from "@/lib/db";
import {
  clearMailFailure,
  countedSends,
  DAILY_LIMIT_ERROR,
  mailErrorText,
  sendWith,
  sendWithinLimit,
  smtpSettings,
  type SmtpSettings,
} from "@/lib/mail";

const BATCH_SIZE = 20;
// Retries double from a minute; the seventh failure is the last, about an
// hour in. An email is news: a day late it is worth less than the noise of
// retrying, and a server that refuses for an hour needs the Owner, who sees
// the failure in the product's settings.
const MAX_ATTEMPTS = 7;
const BASE_BACKOFF_MS = 60_000;
const CLAIM_LEASE_SECONDS = 5 * 60;
// The shortest wait for an email held by the Owner's daily limit.
const LIMIT_RETRY_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
// A password link an affiliate asked for works for an hour, so it is never
// held by the daily limit. It still counts toward it. Asking is throttled.
const PASSWORD_LINK = "password:";

// The same SKIP LOCKED claim as the webhook queue (claim.ts), lease included,
// so a worker that dies mid-send leaves the row to be claimed again. Like
// claim.ts, a row whose lease ran out on its last attempt is failed first,
// or it would be reclaimed forever.
export async function claimEmails(): Promise<Email[]> {
  await db.$executeRaw`
    UPDATE "Email"
    SET status = 'FAILED', text = '', html = '',
        "lastError" = COALESCE("lastError", 'The worker stopped while sending this email.')
    WHERE status = 'SENDING'
      AND "nextAttemptAt" <= now()
      AND attempts >= ${MAX_ATTEMPTS};
  `;

  return db.$queryRaw<Email[]>(Prisma.sql`
    WITH claimed AS (
      SELECT id
      FROM "Email"
      WHERE status IN ('PENDING', 'SENDING')
        AND "nextAttemptAt" <= now()
      ORDER BY "createdAt" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${BATCH_SIZE}
    )
    UPDATE "Email" e
    SET status = 'SENDING',
        attempts = e.attempts + 1,
        "nextAttemptAt" = now() + ${CLAIM_LEASE_SECONDS} * interval '1 second'
    FROM claimed
    WHERE e.id = claimed.id
    RETURNING e.*;
  `);
}

// Every write below is updateMany: a product deleted mid-batch takes its rows
// with it, and a missing row must not stop the rest of the batch.
//
// Once an email is sent or given up on, its body goes: a password email holds
// a live link, and the database is no place to keep one.
const DONE = { text: "", html: "" };

async function retryLater(email: Email, message: string): Promise<void> {
  const terminal = email.attempts >= MAX_ATTEMPTS;
  await db.email.updateMany({
    where: { id: email.id },
    data: terminal
      ? { status: "FAILED", lastError: message, ...DONE }
      : { status: "PENDING", lastError: message, nextAttemptAt: new Date(Date.now() + BASE_BACKOFF_MS * 2 ** (email.attempts - 1)) },
  });
  if (terminal) {
    await db.merchant.updateMany({ where: { id: email.merchantId }, data: { emailFailure: message, emailFailedAt: new Date() } });
  }
}

/**
 * Held back by the Owner's daily limit on the platform's server: back in the
 * queue until there is room, the claim's attempt given back, since nothing
 * was tried.
 */
async function holdForLimit(email: Email, until: Date): Promise<void> {
  await db.email.updateMany({
    where: { id: email.id },
    data: { status: "PENDING", attempts: { decrement: 1 }, lastError: DAILY_LIMIT_ERROR, nextAttemptAt: until },
  });
}

/**
 * When the Owner's limit has room again: once the oldest send it counts
 * leaves the 24 hours. Everything else of theirs waiting for the platform's
 * server moves there in one go, so one Owner's backlog does not fill every
 * batch and hold up everyone else's email.
 */
async function holdOwner(ownerId: string): Promise<Date> {
  const oldest = await db.email.findFirst({ where: countedSends(ownerId), orderBy: { sentAt: "asc" }, select: { sentAt: true } });
  const until = new Date(Math.max((oldest?.sentAt?.getTime() ?? 0) + DAY_MS, Date.now() + LIMIT_RETRY_MS));
  await db.email.updateMany({
    where: {
      status: "PENDING",
      nextAttemptAt: { lt: until },
      NOT: { dedupeKey: { startsWith: PASSWORD_LINK } },
      merchant: { ownerId, OR: [{ smtpHost: null }, { smtpPort: null }, { mailFrom: null }] },
    },
    data: { lastError: DAILY_LIMIT_ERROR, nextAttemptAt: until },
  });
  return until;
}

export async function sendDueEmails(send: typeof sendWith = sendWith): Promise<void> {
  const batch = await claimEmails();
  // Read once per product per batch: most batches are one product.
  const servers = new Map<string, SmtpSettings | null | "unreadable">();
  // A product whose server could not be reached: the rest of its batch waits
  // for the next try instead of each one waiting out the same timeout.
  const unreachable = new Map<string, string>();
  // Owners at their daily limit, and when it has room again.
  const heldUntil = new Map<string, Date>();

  for (const email of batch) {
    if (!servers.has(email.merchantId)) {
      try {
        servers.set(email.merchantId, await smtpSettings(email.merchantId));
      } catch (err) {
        console.error(`[worker] could not read the mail settings of product ${email.merchantId}`, err);
        servers.set(email.merchantId, "unreadable");
      }
    }
    const server = servers.get(email.merchantId);
    if (server === "unreadable") {
      await retryLater(email, "The saved mail settings could not be read. Connect again.");
      continue;
    }
    if (!server) {
      // Turned off after this was queued: dropped, as turning off says.
      await db.email.updateMany({ where: { id: email.id }, data: { status: "FAILED", lastError: "Email is off", ...DONE } });
      continue;
    }
    const skipped = unreachable.get(email.merchantId);
    if (skipped) {
      await retryLater(email, skipped);
      continue;
    }
    const asked = email.dedupeKey.startsWith(PASSWORD_LINK);
    const platform = server.platform && asked ? { ...server.platform, dailyLimit: null } : server.platform;
    const until = platform && !asked && heldUntil.get(platform.ownerId);
    if (until) {
      await holdForLimit(email, until);
      continue;
    }
    let sent = true;
    try {
      // Replies reach the Owner; an email to the Owner needs no Reply-To.
      const toOwner = email.to.toLowerCase() === platform?.replyTo.toLowerCase();
      const message = platform && !toOwner ? { ...email, replyTo: platform.replyTo } : email;
      const markSent = async (client: Prisma.TransactionClient) => {
        await client.email.updateMany({
          where: { id: email.id },
          data: { status: "SENT", sentAt: new Date(), lastError: null, ...(platform ? { sentByPlatform: true } : {}), ...DONE },
        });
        // The link's life starts now, however long the email waited.
        if (email.linkTokenId) {
          await client.$executeRaw`
            UPDATE "AffiliateLoginToken" SET "expiresAt" = now() + ("expiresAt" - "createdAt")
            WHERE id = ${email.linkTokenId} AND "usedAt" IS NULL`;
        }
      };
      if (platform) {
        sent = await sendWithinLimit(platform, () => send(server, message), markSent);
      } else {
        await send(server, message);
        await markSent(db);
      }
      if (sent) await clearMailFailure(email.merchantId);
    } catch (err) {
      const message = mailErrorText(err, server);
      const code = (err as { code?: string }).code ?? "";
      console.error(`[worker] email ${email.id} failed: ${message}`, code);
      if (["ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS", "EAUTH"].includes(code)) unreachable.set(email.merchantId, message);
      await retryLater(email, message);
    }
    if (!sent && platform) {
      const until = await holdOwner(platform.ownerId);
      heldUntil.set(platform.ownerId, until);
      await holdForLimit(email, until);
    }
  }
}

let sending = false;

/** One pass of the queue at a time. Never throws. */
export async function runEmailSender(): Promise<void> {
  if (sending) return;
  sending = true;
  try {
    await sendDueEmails();
  } catch (err) {
    console.error("[worker] sending email failed", err);
  } finally {
    sending = false;
  }
}
