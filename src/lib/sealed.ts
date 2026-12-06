import { encrypt, decrypt } from "@/lib/crypto";

// A small value sealed with the master key (AES-GCM), for something handed
// out in a link that must come back unread and unchanged: an OAuth client or
// code, an invitation. Nothing is stored for it. `kind` is sealed in with it
// (GCM additional data), so one sort cannot be relabelled as another: an
// OAuth client, whose contents the caller chooses, never opens as a code or
// an invite.

const context = (kind: string) => `supaffi sealed ${kind}`;

export function seal(kind: string, data: unknown): string {
  return `${kind}.${encrypt(JSON.stringify(data), context(kind)).replaceAll(":", ".")}`;
}

export function unseal<T>(kind: string, value: unknown): T | null {
  if (typeof value !== "string" || !value.startsWith(`${kind}.`) || value.length > 4000) return null;
  const parts = value.slice(kind.length + 1).split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(decrypt(parts.join(":"), context(kind))) as T;
  } catch {
    return null;
  }
}
