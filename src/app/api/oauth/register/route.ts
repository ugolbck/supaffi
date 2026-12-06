import { oauthGate, oauthJson, preflight, readBody } from "@/lib/oauthHttp";
import { registerClient } from "@/lib/oauth";

// Dynamic client registration: an assistant introduces itself before asking
// the Owner to approve it. Stores nothing (src/lib/oauth.ts).
export async function POST(request: Request) {
  const gate = await oauthGate(request, true);
  if ("response" in gate) return gate.response;
  const body = await readBody(request);
  const result = registerClient(body);
  if ("error" in result) return oauthJson(400, { error: "invalid_client_metadata", error_description: result.error });
  return oauthJson(201, {
    client_id: result.clientId,
    client_name: result.client.name,
    redirect_uris: result.client.redirectUris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code"],
    response_types: ["code"],
  });
}

export const OPTIONS = preflight;
