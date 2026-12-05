"use server";

import { redirect } from "next/navigation";
import { requireOwner } from "@/app/requireOwner";
import { checkAuthorizeRequest, issueCode, redirectWith } from "@/lib/oauth";
import { requestHost } from "@/lib/requestHost";
import { originFor } from "@/lib/url";

/**
 * The Owner's answer to an assistant asking to connect. The request is checked
 * again here: what the page bound is posted back by the browser, and only a
 * registered client's own return address is ever redirected to.
 */
export async function answerAction(params: Record<string, string>, formData: FormData): Promise<void> {
  const ownerId = await requireOwner();
  const checked = checkAuthorizeRequest(params);
  if ("fatal" in checked) redirect("/dashboard/mcp");
  if ("error" in checked) redirect(redirectWith(checked.redirectUri, { error: checked.error, state: checked.state }));

  const { request } = checked;
  const iss = originFor((await requestHost()) ?? "localhost");
  if (formData.get("answer") !== "allow") {
    redirect(redirectWith(request.redirectUri, { error: "access_denied", state: request.state, iss }));
  }
  const code = issueCode(ownerId, request, formData.get("access") === "write");
  redirect(redirectWith(request.redirectUri, { code, state: request.state, iss }));
}
