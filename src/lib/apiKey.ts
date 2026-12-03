import { createHash, randomBytes } from "crypto";
import { db } from "@/lib/db";

// Keys an Owner makes for an AI assistant (the MCP endpoint, /api/mcp). A key
// is 32 random bytes, so a plain SHA-256 is enough to store it: there is
// nothing to guess, only a database to leak, and the hash gives that leak
// nothing it can use. Same reasoning as the affiliate password links.

export const API_KEY_PREFIX = "spf_";
export const MAX_API_KEYS = 20;
export const MAX_KEY_NAME = 60;
/** lastUsedAt is written at most this often, so a busy key is not a write per request. */
const TOUCH_EVERY_MS = 60_000;

export type ApiKeyRow = {
  id: string;
  name: string;
  prefix: string;
  canWrite: boolean;
  lastUsedAt: Date | null;
  createdAt: Date;
};

export type ApiKeyPrincipal = { keyId: string; ownerId: string; canWrite: boolean };

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function newKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

function cleanName(name: string): string {
  // Shown back in a table cell and in the OAuth consent screen: one line, capped.
  return name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_KEY_NAME);
}

/**
 * Makes a key and answers it once. Only its hash is kept, so it cannot be
 * shown again. `grant` is the OAuth code it was issued for: unique, so the
 * same code can never be exchanged twice.
 */
export async function createApiKey(
  ownerId: string,
  input: { name: string; canWrite: boolean; grant?: string }
): Promise<{ error: string } | { key: string; row: ApiKeyRow }> {
  const name = cleanName(input.name);
  if (!name) return { error: "Name is required" };

  const key = newKey();
  return db.$transaction(async (tx) => {
    // Locks the Owner row so parallel requests count one at a time.
    const owner = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Owner" WHERE "id" = ${ownerId} FOR UPDATE`;
    if (owner.length === 0) return { error: "Account not found" };
    // Signing the same assistant in again replaces the key it had, so
    // reconnecting does not pile up keys toward the cap.
    // Only one from another code: a replayed code must still hit the unique
    // grantHash below rather than delete the key it was first traded for.
    if (input.grant) {
      await tx.apiKey.deleteMany({ where: { ownerId, name, grantHash: { not: hashApiKey(input.grant) } } });
    }
    const count = await tx.apiKey.count({ where: { ownerId } });
    if (count >= MAX_API_KEYS) return { error: `You can have up to ${MAX_API_KEYS} keys. Revoke one to add another.` };
    const row = await tx.apiKey.create({
      data: {
        ownerId,
        name,
        keyHash: hashApiKey(key),
        prefix: key.slice(0, API_KEY_PREFIX.length + 6),
        canWrite: input.canWrite,
        grantHash: input.grant ? hashApiKey(input.grant) : null,
      },
      select: ROW,
    });
    return { key, row };
  });
}

const ROW = { id: true, name: true, prefix: true, canWrite: true, lastUsedAt: true, createdAt: true } as const;

export async function listApiKeys(ownerId: string): Promise<ApiKeyRow[]> {
  return db.apiKey.findMany({ where: { ownerId }, select: ROW, orderBy: { createdAt: "desc" } });
}

/** Deletes the key. Scoped to its Owner: another Owner's key id matches nothing. */
export async function revokeApiKey(ownerId: string, keyId: string): Promise<boolean> {
  const { count } = await db.apiKey.deleteMany({ where: { id: keyId, ownerId } });
  return count > 0;
}

/** The key an `Authorization: Bearer` header carries, or null when it carries none. */
export function bearerKey(header: string | null): string | null {
  const match = header?.match(/^Bearer\s+(\S+)\s*$/i);
  const key = match?.[1];
  return key && key.startsWith(API_KEY_PREFIX) && key.length <= 200 ? key : null;
}

/** Who a key acts for, or null for a key that does not exist or was revoked. */
export async function authenticateApiKey(key: string, now = new Date()): Promise<ApiKeyPrincipal | null> {
  const row = await db.apiKey.findUnique({
    where: { keyHash: hashApiKey(key) },
    select: { id: true, ownerId: true, canWrite: true, lastUsedAt: true },
  });
  if (!row) return null;
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() >= TOUCH_EVERY_MS) {
    await db.apiKey.updateMany({ where: { id: row.id }, data: { lastUsedAt: now } });
  }
  return { keyId: row.id, ownerId: row.ownerId, canWrite: row.canWrite };
}
