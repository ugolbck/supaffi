import { describe, it, expect, beforeAll } from "vitest";
import { seal, unseal } from "@/lib/sealed";
import { encrypt, decrypt } from "@/lib/crypto";

beforeAll(() => {
  process.env.MASTER_ENCRYPTION_KEY ??= "0".repeat(64);
});

describe("sealed values", () => {
  it("open as the kind they were sealed as", () => {
    expect(unseal("c1", seal("c1", { a: 1 }))).toEqual({ a: 1 });
  });

  it("do not open when relabelled as another kind", () => {
    const client = seal("c1", { redirectUris: ["https://example.com/cb"], name: "x" });
    expect(unseal("g1", `g1.${client.slice("c1.".length)}`)).toBeNull();
    expect(unseal("i1", `i1.${client.slice("c1.".length)}`)).toBeNull();
  });

  it("do not open when changed", () => {
    const value = seal("c1", { a: 1 });
    const parts = value.split(".");
    parts[3] = (parts[3][0] === "0" ? "1" : "0") + parts[3].slice(1);
    expect(unseal("c1", parts.join("."))).toBeNull();
  });
});

describe("encrypt with a context", () => {
  it("decrypts only with the same context", () => {
    const sealed = encrypt("secret", "one");
    expect(decrypt(sealed, "one")).toBe("secret");
    expect(() => decrypt(sealed, "two")).toThrow();
    expect(() => decrypt(sealed)).toThrow();
  });

  it("leaves values without a context as before", () => {
    expect(decrypt(encrypt("secret"))).toBe("secret");
    expect(() => decrypt(encrypt("secret"), "one")).toThrow();
  });
});
