import { oauthGate, oauthJson, preflight } from "@/lib/oauthHttp";
import { authorizationServerMetadata } from "@/lib/oauth";

// Served at /.well-known/oauth-authorization-server (next.config.ts).
export async function GET(request: Request) {
  const gate = await oauthGate(request, false);
  if ("response" in gate) return gate.response;
  return oauthJson(200, authorizationServerMetadata(gate.origin));
}

export const OPTIONS = preflight;
