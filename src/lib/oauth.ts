import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { encrypt, decrypt } from "@/lib/crypto";
import { createApiKey } from "@/lib/apiKey";
import { isUniqueConstraintErrorOn } from "@/lib/prismaErrors";
import { isLocalDomain } from "@/lib/url";
import { takeFromEach, windowLimit } from "@/lib/rateLimit";
import { isPrivateAddress } from "@/lib/clientAddress";

// Signing in an AI assistant (OAuth 2.1 with PKCE, as MCP clients expect),
// for the assistants that cannot be handed a key, ChatGPT among them. The
// assistant registers itself, the Owner approves it on a dashboard page, and
// the access token it gets is an ordinary key (src/lib/apiKey.ts), listed and
// revocable with the others.
//
// Nothing is stored until a key is issued. A registered client and an
// authorization code are both sealed with the master key (AES-GCM, so they
// cannot be read or forged), and a code is single use because the key issued
// for it records the code's hash under a unique constraint.

export const SCOPES = ["read", "write"] as const;
const CODE_TTL_MS = 5 * 60_000;
const MAX_REDIRECTS = 5;
const MAX_URI = 500;
const MAX_CLIENT_NAME = 60;

export type OAuthClient = { redirectUris: string[]; name: string };

function seal(kind: string, data: unknown): string {
  return `${kind}.${encrypt(JSON.stringify(data)).replaceAll(":", ".")}`;
}

function open<T>(kind: string, value: string): T | null {
  if (typeof value !== "string" || !value.startsWith(`${kind}.`) || value.length > 4000) return null;
  const parts = value.slice(kind.length + 1).split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(decrypt(parts.join(":"))) as T;
  } catch {
    return null;
  }
}

/**
 * Where an assistant may be sent back to: HTTPS anywhere, or plain HTTP on
 * this machine only (desktop clients listen on a loopback port). No fragment,
 * no credentials in the URL.
 */
function allowedRedirect(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_URI) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hash || url.username || url.password) return null;
  if (url.protocol === "https:") return raw;
  if (url.protocol === "http:" && isLocalDomain(url.host)) return raw;
  return null;
}

/** Dynamic client registration (RFC 7591), public clients only. */
export function registerClient(body: unknown): { error: string } | { clientId: string; client: OAuthClient } {
  const input = (body ?? {}) as { redirect_uris?: unknown; client_name?: unknown };
  if (!Array.isArray(input.redirect_uris) || input.redirect_uris.length === 0 || input.redirect_uris.length > MAX_REDIRECTS) {
    return { error: "redirect_uris must list 1 to 5 addresses" };
  }
  const redirectUris: string[] = [];
  for (const uri of input.redirect_uris) {
    const ok = allowedRedirect(uri);
    if (!ok) return { error: "Every redirect URI must be https, or http on localhost" };
    redirectUris.push(ok);
  }
  const rawName = typeof input.client_name === "string" ? input.client_name : "";
  const name = rawName.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_CLIENT_NAME) || new URL(redirectUris[0]).hostname;
  const client = { redirectUris, name };
  return { clientId: seal("c1", client), client };
}

export function findClient(clientId: string): OAuthClient | null {
  const client = open<OAuthClient>("c1", clientId);
  if (!client || !Array.isArray(client.redirectUris) || typeof client.name !== "string") return null;
  return client;
}

export type AuthorizeRequest = {
  clientId: string;
  client: OAuthClient;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  /** Whether the assistant asked to change things, not only read them. */
  wantsWrite: boolean;
};

/**
 * Checks what an assistant sent to the approval page. An unknown client or a
 * redirect it did not register is `fatal`: there is nowhere safe to send the
 * Owner back to, so the page shows the error instead of redirecting.
 */
export function checkAuthorizeRequest(
  params: Record<string, string | undefined>
): { fatal: string } | { error: string; redirectUri: string; state: string | null } | { request: AuthorizeRequest } {
  const client = params.client_id ? findClient(params.client_id) : null;
  if (!client) return { fatal: "This assistant is not registered with this Supaffi. Start connecting again from the assistant." };
  const redirectUri = params.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    return { fatal: "The address this assistant asked to return to is not one it registered." };
  }
  const state = params.state ?? null;
  if (params.response_type !== "code") return { error: "unsupported_response_type", redirectUri, state };
  const challenge = params.code_challenge ?? "";
  if (params.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
    return { error: "invalid_request", redirectUri, state };
  }
  const scopes = (params.scope ?? "").split(/\s+/).filter(Boolean);
  return {
    request: {
      clientId: params.client_id!,
      client,
      redirectUri,
      codeChallenge: challenge,
      state,
      wantsWrite: scopes.includes("write"),
    },
  };
}

type Code = { o: string; c: string; r: string; ch: string; w: boolean; n: string; e: number; x: string };

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** The code the Owner's approval sends back to the assistant. */
export function issueCode(ownerId: string, request: AuthorizeRequest, canWrite: boolean, now = Date.now()): string {
  const code: Code = {
    o: ownerId,
    c: sha256(request.clientId),
    r: request.redirectUri,
    ch: request.codeChallenge,
    w: canWrite,
    n: request.client.name,
    e: now + CODE_TTL_MS,
    x: randomBytes(16).toString("hex"),
  };
  return seal("g1", code);
}

/** Where the approval or the refusal sends the Owner back to. */
export function redirectWith(redirectUri: string, params: Record<string, string | null>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value);
  return url.toString();
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export type TokenError = { error: "invalid_request" | "invalid_grant" | "unsupported_grant_type" | "access_denied"; description: string };

/**
 * The token endpoint's work: a code for a key. `canUse` is owners.canUse,
 * asked by the route.
 */
export async function exchangeCode(
  form: Record<string, string | undefined>,
  canUse: (ownerId: string) => Promise<boolean>,
  now = Date.now()
): Promise<TokenError | { accessToken: string; scope: string }> {
  if (form.grant_type !== "authorization_code") return { error: "unsupported_grant_type", description: "Only authorization_code is supported" };
  const code = form.code ? open<Code>("g1", form.code) : null;
  if (!code || typeof code.e !== "number" || typeof code.x !== "string" || code.e < now) return { error: "invalid_grant", description: "The code is invalid or expired" };
  if (!form.client_id || !sameText(sha256(form.client_id), code.c)) return { error: "invalid_grant", description: "The code was issued to another client" };
  if (form.redirect_uri !== undefined && form.redirect_uri !== code.r) return { error: "invalid_grant", description: "redirect_uri does not match" };
  const verifier = form.code_verifier ?? "";
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return { error: "invalid_request", description: "code_verifier is missing or malformed" };
  if (!sameText(createHash("sha256").update(verifier).digest("base64url"), code.ch)) {
    return { error: "invalid_grant", description: "code_verifier does not match" };
  }
  if (!(await canUse(code.o))) return { error: "access_denied", description: "This account cannot use Supaffi right now" };

  try {
    // The grant is the code's sealed nonce, not its text: the text has other
    // spellings (hex case, a stray digit) that open to the same code.
    const made = await createApiKey(code.o, { name: `${code.n} (signed in)`, canWrite: code.w, grant: code.x });
    if ("error" in made) return { error: "access_denied", description: made.error };
    return { accessToken: made.key, scope: code.w ? "read write" : "read" };
  } catch (err) {
    if (isUniqueConstraintErrorOn(err, "grantHash")) return { error: "invalid_grant", description: "The code was already used" };
    throw err;
  }
}

/** The two metadata documents an MCP client reads to find the sign-in. */
export function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/api/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "Supaffi",
  };
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/dashboard/ai/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...SCOPES],
  };
}

// Registration and the token endpoint take requests from anyone, so each
// address gets a budget, and all of them together a larger one. A missing or
// private address means the proxy in front did not report the visitor, so it
// is held to the shared budget alone rather than everyone sharing one bucket.
const perAddress = windowLimit({ name: "oauth", windowMs: 60_000, max: 30, maxTracked: 5_000, eviction: "fewestHits" });
const overall = windowLimit({ name: "oauth-all", windowMs: 60_000, max: 600, maxTracked: 1 });

export function takeOAuthRequest(address: string | null, now = Date.now()): boolean {
  const limits: [typeof overall, string][] = [[overall, "all"]];
  if (address && !isPrivateAddress(address)) limits.push([perAddress, address]);
  return takeFromEach(limits, now);
}

/** Test seam. */
export function resetOAuthLimit(): void {
  perAddress.reset();
  overall.reset();
}
