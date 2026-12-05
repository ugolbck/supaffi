"use server";

import { revalidatePath } from "next/cache";
import { requireOwner } from "@/app/requireOwner";
import { createApiKey, revokeApiKey } from "@/lib/apiKey";

/** Makes a key. The key comes back once, here, and is never shown again. */
export async function createKeyAction(input: {
  name: string;
  canWrite: boolean;
}): Promise<{ error: string } | { key: string }> {
  const ownerId = await requireOwner();
  const made = await createApiKey(ownerId, { name: String(input.name ?? ""), canWrite: input.canWrite === true });
  if ("error" in made) return made;
  revalidatePath("/dashboard/mcp");
  return { key: made.key };
}

export async function revokeKeyAction(keyId: string): Promise<void> {
  const ownerId = await requireOwner();
  await revokeApiKey(ownerId, String(keyId));
  revalidatePath("/dashboard/mcp");
}
