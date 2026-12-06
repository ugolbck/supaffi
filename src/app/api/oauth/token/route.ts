import { ext } from "@/extensions";
import { oauthGate, oauthJson, preflight, readBody } from "@/lib/oauthHttp";
import { exchangeCode } from "@/lib/oauth";

// Trades the code from the Owner's approval for a key. owners.canUse is asked
// for the Owner who approved, before a key is made.
export async function POST(request: Request) {
  const gate = await oauthGate(request, true);
  if ("response" in gate) return gate.response;
  const body = await readBody(request);
  if (!body) return oauthJson(400, { error: "invalid_request", error_description: "Unreadable body" });
  const form = Object.fromEntries(Object.entries(body).map(([k, v]) => [k, typeof v === "string" ? v : undefined]));
  const result = await exchangeCode(form, (ownerId) => ext.owners.canUse(ownerId));
  if ("error" in result) return oauthJson(400, { error: result.error, error_description: result.description });
  return oauthJson(200, { access_token: result.accessToken, token_type: "Bearer", scope: result.scope });
}

export const OPTIONS = preflight;
