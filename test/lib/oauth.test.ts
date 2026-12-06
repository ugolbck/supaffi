// Signing an AI assistant in: registration, the approval request, and the
// code exchange that ends in a key. Destructive on the scratch DATABASE_URL.
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { createHash, randomBytes } from "crypto";

process.env.MASTER_ENCRYPTION_KEY ??= "0".repeat(64);

import { db } from "@/lib/db";
import { authenticateApiKey, MAX_API_KEYS, createApiKey, listApiKeys } from "@/lib/apiKey";
import { checkAuthorizeRequest, exchangeCode, findClient, issueCode, registerClient, redirectWith, resetOAuthLimit, takeOAuthRequest } from "@/lib/oauth";

const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function registered() {
  const result = registerClient({ redirect_uris: [REDIRECT], client_name: "ChatGPT" });
  if ("error" in result) throw new Error(result.error);
  return result.clientId;
}

function approve(ownerId: string, canWrite: boolean, now = Date.now()) {
  const clientId = registered();
  const { verifier, challenge } = pkce();
  const checked = checkAuthorizeRequest({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    scope: "read write",
  });
  if (!("request" in checked)) throw new Error("refused");
  return { clientId, verifier, code: issueCode(ownerId, checked.request, canWrite, now) };
}

const yes = async () => true;

describe("OAuth for AI assistants", () => {
  let ownerId: string;

  beforeEach(async () => {
    await db.apiKey.deleteMany();
    await db.owner.deleteMany({ where: { email: { startsWith: "oauth-" } } });
    ownerId = (await db.owner.create({ data: { email: `oauth-${crypto.randomUUID()}@example.com`, passwordHash: "x" } })).id;
  });
  afterAll(async () => {
    await db.apiKey.deleteMany();
    await db.owner.deleteMany({ where: { email: { startsWith: "oauth-" } } });
    await db.$disconnect();
  });

  describe("registration", () => {
    it("seals the client into its id, storing nothing", () => {
      const result = registerClient({ redirect_uris: [REDIRECT, "http://127.0.0.1:6274/callback"], client_name: "Claude\n" });
      expect("clientId" in result && findClient(result.clientId)).toEqual({ redirectUris: [REDIRECT, "http://127.0.0.1:6274/callback"], name: "Claude" });
    });

    it("refuses plain http off this machine, fragments, credentials and too many addresses", () => {
      for (const uris of [[], ["http://evil.example.com/cb"], ["https://x.example.com/cb#frag"], ["https://u:p@x.example.com/cb"], ["javascript:alert(1)"], Array(6).fill(REDIRECT), "nope"]) {
        expect("error" in registerClient({ redirect_uris: uris }), JSON.stringify(uris)).toBe(true);
      }
    });

    it("does not accept a forged or altered client id", () => {
      const id = registered();
      expect(findClient(id.slice(0, -2) + (id.endsWith("00") ? "11" : "00"))).toBeNull();
      expect(findClient("c1.aa.bb.cc")).toBeNull();
      expect(findClient("x")).toBeNull();
    });
  });

  describe("the approval request", () => {
    it("is fatal for an unknown client or an unregistered return address, so nothing redirects", () => {
      expect(checkAuthorizeRequest({ client_id: "c1.nope", redirect_uri: REDIRECT })).toHaveProperty("fatal");
      expect(checkAuthorizeRequest({ client_id: registered(), redirect_uri: "https://evil.example.com/cb" })).toHaveProperty("fatal");
    });

    it("sends other mistakes back to the assistant", () => {
      const base = { client_id: registered(), redirect_uri: REDIRECT, state: "s" };
      expect(checkAuthorizeRequest({ ...base, response_type: "token" })).toMatchObject({ error: "unsupported_response_type", state: "s" });
      expect(checkAuthorizeRequest({ ...base, response_type: "code", code_challenge: pkce().challenge, code_challenge_method: "plain" })).toMatchObject({ error: "invalid_request" });
      expect(checkAuthorizeRequest({ ...base, response_type: "code", code_challenge_method: "S256" })).toMatchObject({ error: "invalid_request" });
    });

    it("builds the return address keeping its own query", () => {
      expect(redirectWith("https://x.example.com/cb?a=1", { code: "c", state: null })).toBe("https://x.example.com/cb?a=1&code=c");
    });
  });

  describe("the code exchange", () => {
    it("trades an approved code for a key with the access the Owner chose", async () => {
      const { clientId, verifier, code } = approve(ownerId, false);
      const result = await exchangeCode({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier }, yes);
      expect(result).toMatchObject({ scope: "read" });
      if (!("accessToken" in result)) throw new Error("refused");
      expect(await authenticateApiKey(result.accessToken)).toMatchObject({ ownerId, canWrite: false });
      expect(await listApiKeys(ownerId)).toMatchObject([{ name: "ChatGPT", signedIn: true }]);
    });

    it("uses a code once", async () => {
      const { clientId, verifier, code } = approve(ownerId, true);
      const form = { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier };
      expect(await exchangeCode(form, yes)).toHaveProperty("accessToken");
      expect(await exchangeCode(form, yes)).toMatchObject({ error: "invalid_grant", description: "The code was already used" });
      expect(await db.apiKey.count({ where: { ownerId } })).toBe(1);
    });

    it("uses a code once however its text is spelled", async () => {
      const { clientId, verifier, code } = approve(ownerId, true);
      const form = { grant_type: "authorization_code", client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier };
      expect(await exchangeCode({ ...form, code }, yes)).toHaveProperty("accessToken");
      for (const variant of [code.toUpperCase().replace(/^G1\./, "g1."), `${code}0`]) {
        const again = await exchangeCode({ ...form, code: variant }, yes);
        expect(again, variant.slice(-8)).not.toHaveProperty("accessToken");
      }
      expect(await db.apiKey.count({ where: { ownerId } })).toBe(1);
    });

    it("replaces the key an assistant had when it signs in again", async () => {
      const first = approve(ownerId, false, Date.now() - 1000);
      const second = approve(ownerId, true);
      const exchange = (x: ReturnType<typeof approve>) =>
        exchangeCode({ grant_type: "authorization_code", code: x.code, client_id: x.clientId, redirect_uri: REDIRECT, code_verifier: x.verifier }, yes);
      await createApiKey(ownerId, { name: "ChatGPT", canWrite: false });
      const one = await exchange(first);
      const two = await exchange(second);
      if (!("accessToken" in one) || !("accessToken" in two)) throw new Error("refused");
      expect(await authenticateApiKey(one.accessToken)).toBeNull();
      expect(await authenticateApiKey(two.accessToken)).toMatchObject({ canWrite: true });
      // The first code, still within its five minutes, cannot take the newer key's place.
      expect(await exchange(first)).toMatchObject({ error: "invalid_grant" });
      expect(await authenticateApiKey(two.accessToken)).toMatchObject({ canWrite: true });
      // A key made by hand with the assistant's name is not one of its sign-ins.
      expect(await db.apiKey.count({ where: { ownerId } })).toBe(2);
    });

    it("refuses a wrong verifier, another client, another return address, an expired code and a refused Owner", async () => {
      const { clientId, verifier, code } = approve(ownerId, true);
      const form = { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier };
      expect(await exchangeCode({ ...form, code_verifier: pkce().verifier }, yes)).toMatchObject({ error: "invalid_grant" });
      expect(await exchangeCode({ ...form, client_id: registered() + "x" }, yes)).toMatchObject({ error: "invalid_grant" });
      expect(await exchangeCode({ ...form, redirect_uri: "https://evil.example.com/cb" }, yes)).toMatchObject({ error: "invalid_grant" });
      expect(await exchangeCode({ ...form, grant_type: "refresh_token" }, yes)).toMatchObject({ error: "unsupported_grant_type" });
      expect(await exchangeCode({ ...form, code: "g1.forged.code.x" }, yes)).toMatchObject({ error: "invalid_grant" });
      expect(await exchangeCode(form, async () => false)).toMatchObject({ error: "access_denied" });

      const old = approve(ownerId, true, Date.now() - 10 * 60_000);
      expect(await exchangeCode({ ...form, code: old.code, client_id: old.clientId, code_verifier: old.verifier }, yes)).toMatchObject({
        error: "invalid_grant",
        description: "The code is invalid or expired",
      });
      expect(await db.apiKey.count({ where: { ownerId } })).toBe(0);
    });

    it("stops at the key limit", async () => {
      for (let i = 0; i < MAX_API_KEYS; i++) await createApiKey(ownerId, { name: `k${i}`, canWrite: false });
      const { clientId, verifier, code } = approve(ownerId, false);
      expect(await exchangeCode({ grant_type: "authorization_code", code, client_id: clientId, code_verifier: verifier }, yes)).toMatchObject({ error: "access_denied" });
    });
  });

  it("limits registration and token calls per public address, and all together", () => {
    resetOAuthLimit();
    for (let i = 0; i < 30; i++) expect(takeOAuthRequest("203.0.113.5")).toBe(true);
    expect(takeOAuthRequest("203.0.113.5")).toBe(false);
    // An unreported or private address does not share one small bucket.
    for (let i = 0; i < 100; i++) expect(takeOAuthRequest(null)).toBe(true);
    for (let i = 0; i < 100; i++) expect(takeOAuthRequest("10.0.0.2")).toBe(true);
    resetOAuthLimit();
  });
});
