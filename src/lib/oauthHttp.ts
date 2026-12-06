import { clientAddress } from "@/lib/clientAddress";
import { isMerchantDomain } from "@/lib/merchantDomain";
import { publicOrigin } from "@/lib/mcp/endpoint";
import { takeOAuthRequest } from "@/lib/oauth";

// What the OAuth routes share. Called from an assistant's servers, and from a
// browser for the clients that run in one, so every answer allows any origin:
// none of them read a cookie.

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
};

export function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

export function oauthJson(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { ...CORS, "Cache-Control": "no-store" } });
}

/**
 * The origin to describe, or a response that ends the request: not found on a
 * product's affiliate domain, and too many requests from one address.
 */
export async function oauthGate(request: Request, limited: boolean): Promise<{ origin: string } | { response: Response }> {
  // The budget first, so a flood costs no database lookup.
  if (limited && !takeOAuthRequest(clientAddress(request.headers))) {
    return { response: oauthJson(429, { error: "slow_down", error_description: "Too many requests. Wait a minute." }) };
  }
  if (await isMerchantDomain(request.headers.get("x-forwarded-host") ?? request.headers.get("host"))) {
    return { response: new Response(null, { status: 404 }) };
  }
  return { origin: publicOrigin(request) };
}

const MAX_BODY = 16_000;

/** A token or registration body, form encoded or JSON. */
export async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const type = request.headers.get("content-type") ?? "";
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return null;
  const text = await request.text();
  if (text.length > MAX_BODY) return null;
  try {
    if (type.includes("application/json")) {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    }
    return Object.fromEntries(new URLSearchParams(text));
  } catch {
    return null;
  }
}
