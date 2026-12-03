// Keys for AI assistants: made once, stored as a hash, scoped to their Owner.
// Destructive on the scratch DATABASE_URL.
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { createHash } from "crypto";
import { db } from "@/lib/db";
import {
  MAX_API_KEYS,
  authenticateApiKey,
  bearerKey,
  createApiKey,
  hashApiKey,
  listApiKeys,
  revokeApiKey,
} from "@/lib/apiKey";

process.env.MASTER_ENCRYPTION_KEY ??= "0".repeat(64);

async function owner() {
  return (await db.owner.create({ data: { email: `key-${crypto.randomUUID()}@example.com`, passwordHash: "x" } })).id;
}

describe("API keys", () => {
  beforeEach(async () => {
    await db.apiKey.deleteMany();
    await db.owner.deleteMany({ where: { email: { startsWith: "key-" } } });
  });
  afterAll(async () => {
    await db.apiKey.deleteMany();
    await db.owner.deleteMany({ where: { email: { startsWith: "key-" } } });
    await db.$disconnect();
  });

  it("stores only a hash and a short prefix of the key", async () => {
    const ownerId = await owner();
    const made = await createApiKey(ownerId, { name: " Claude ", canWrite: true });
    if ("error" in made) throw new Error(made.error);
    expect(made.key).toMatch(/^spf_[A-Za-z0-9_-]{43}$/);
    const row = await db.apiKey.findUniqueOrThrow({ where: { id: made.row.id } });
    expect(row.keyHash).toBe(hashApiKey(made.key));
    // Keyed by the master key, so the table alone cannot check a guess.
    expect(row.keyHash).not.toBe(createHash("sha256").update(made.key).digest("hex"));
    expect(JSON.stringify(row)).not.toContain(made.key);
    expect(row).toMatchObject({ name: "Claude", prefix: made.key.slice(0, 10), canWrite: true });
  });

  it("requires a name and caps how many an Owner has", async () => {
    const ownerId = await owner();
    expect(await createApiKey(ownerId, { name: "  ", canWrite: false })).toEqual({ error: "Name is required" });
    for (let i = 0; i < MAX_API_KEYS; i++) expect(await createApiKey(ownerId, { name: `k${i}`, canWrite: false })).toHaveProperty("key");
    expect(await createApiKey(ownerId, { name: "one more", canWrite: false })).toHaveProperty("error");
  });

  it("lists and revokes only the Owner's own keys", async () => {
    const [mine, theirs] = [await owner(), await owner()];
    const made = await createApiKey(theirs, { name: "theirs", canWrite: false });
    if ("error" in made) throw new Error(made.error);
    expect(await listApiKeys(mine)).toEqual([]);
    expect(await revokeApiKey(mine, made.row.id)).toBe(false);
    expect(await authenticateApiKey(made.key)).toMatchObject({ ownerId: theirs, canWrite: false });
    expect(await revokeApiKey(theirs, made.row.id)).toBe(true);
    expect(await authenticateApiKey(made.key)).toBeNull();
  });

  it("reads a key from a Bearer header only", () => {
    expect(bearerKey("Bearer spf_abc")).toBe("spf_abc");
    expect(bearerKey("bearer spf_abc ")).toBe("spf_abc");
    expect(bearerKey("spf_abc")).toBeNull();
    expect(bearerKey("Bearer sk_live_abc")).toBeNull();
    expect(bearerKey(`Bearer spf_${"a".repeat(300)}`)).toBeNull();
    expect(bearerKey(null)).toBeNull();
  });

  it("writes lastUsedAt at most once a minute", async () => {
    const made = await createApiKey(await owner(), { name: "k", canWrite: false });
    if ("error" in made) throw new Error(made.error);
    const t0 = new Date("2026-12-01T10:00:00Z");
    await authenticateApiKey(made.key, t0);
    await authenticateApiKey(made.key, new Date(t0.getTime() + 30_000));
    expect((await db.apiKey.findUniqueOrThrow({ where: { id: made.row.id } })).lastUsedAt).toEqual(t0);
    const t1 = new Date(t0.getTime() + 61_000);
    await authenticateApiKey(made.key, t1);
    expect((await db.apiKey.findUniqueOrThrow({ where: { id: made.row.id } })).lastUsedAt).toEqual(t1);
  });
});
