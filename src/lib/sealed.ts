import { encrypt, decrypt } from "@/lib/crypto";

// A small value sealed with the master key (AES-GCM), for something handed
// out in a link that must come back unread and unchanged: an OAuth client or
// code, an invitation. Nothing is stored for it. `kind` keeps one sort from
// being passed off as another.

export function seal(kind: string, data: unknown): string {
  return `${kind}.${encrypt(JSON.stringify(data)).replaceAll(":", ".")}`;
}

export function unseal<T>(kind: string, value: unknown): T | null {
  if (typeof value !== "string" || !value.startsWith(`${kind}.`) || value.length > 4000) return null;
  const parts = value.slice(kind.length + 1).split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(decrypt(parts.join(":"))) as T;
  } catch {
    return null;
  }
}
