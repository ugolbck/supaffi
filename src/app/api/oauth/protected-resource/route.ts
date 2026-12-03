import { oauthGate, oauthJson, preflight } from "@/lib/oauthHttp";
import { protectedResourceMetadata } from "@/lib/oauth";

// Served at /.well-known/oauth-protected-resource (next.config.ts): tells an
// MCP client where to sign in for /api/mcp.
export async function GET(request: Request) {
  const gate = await oauthGate(request, false);
  if ("response" in gate) return gate.response;
  return oauthJson(200, protectedResourceMetadata(gate.origin));
}

export const OPTIONS = preflight;
