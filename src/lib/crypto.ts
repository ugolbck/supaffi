import { randomBytes, createCipheriv, createDecipheriv, createHmac, hkdfSync } from "crypto";

// AES-256-GCM, keyed by MASTER_ENCRYPTION_KEY (ADR 0003). Used for every
// Merchant-supplied credential stored in the database: Stripe secret key,
// Stripe webhook signing secret, email provider config. The key itself
// lives only in the environment, never in the database — losing it makes
// every encrypted credential on this Instance unrecoverable (documented
// in CONTEXT.md, this is a known, accepted trade-off).

function getKey(): Buffer {
  const key = process.env.MASTER_ENCRYPTION_KEY;
  if (!key || key.length !== 64) {
    throw new Error(
      "MASTER_ENCRYPTION_KEY must be set to a 64-character hex string (32 bytes)"
    );
  }
  return Buffer.from(key, "hex");
}

/**
 * `context`, when given, is bound in as GCM additional data: the ciphertext
 * then only decrypts with the same context, so a value made for one use
 * cannot be passed off as another.
 */
export function encrypt(plaintext: string, context?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getKey(), iv);
  if (context !== undefined) cipher.setAAD(Buffer.from(context, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [iv, authTag, encrypted].map((b) => b.toString("hex")).join(":");
}

// GCM accepts a truncated tag unless told the length, and a short tag is far
// easier to forge. encrypt always writes the full 16 bytes, so anything else
// is not ours and is refused before it reaches the decipher.
const AUTH_TAG_LENGTH = 16;

export function decrypt(ciphertext: string, context?: string): string {
  const [ivHex, authTagHex, encryptedHex] = ciphertext.split(":");
  const authTag = Buffer.from(authTagHex ?? "", "hex");
  if (authTag.length !== AUTH_TAG_LENGTH) {
    throw new Error("Invalid ciphertext");
  }
  const decipher = createDecipheriv("aes-256-gcm", getKey(), Buffer.from(ivHex, "hex"), {
    authTagLength: AUTH_TAG_LENGTH,
  });
  if (context !== undefined) decipher.setAAD(Buffer.from(context, "utf8"));
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

/**
 * HMAC-SHA256 of a value under a key derived from the master key for one
 * `purpose`, hex. For looking up a high-entropy secret by its hash: a leaked
 * table of these is useless without the master key, which lives outside the
 * database. A slow password hash would add nothing for a random secret and
 * would cost every request.
 */
export function keyedHash(purpose: string, value: string): string {
  const key = Buffer.from(hkdfSync("sha256", getKey(), Buffer.alloc(0), `supaffi ${purpose}`, 32));
  return createHmac("sha256", key).update(value).digest("hex");
}
