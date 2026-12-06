// What an affiliate is told when claiming a code fails: chosen on the reason
// the code path gives, never on the Owner-facing wording. The session and the
// code path are stubbed.
import { describe, it, expect, vi, beforeEach } from "vitest";

const claimMock = vi.fn();
vi.mock("@/lib/promoCode", () => ({ claimPromoCode: (...args: unknown[]) => claimMock(...args) }));
vi.mock("@/app/affiliates/requireAffiliate", () => ({
  requireAffiliate: async () => ({ affiliateId: "a1", merchant: { name: "Acme" } }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { claimPromoCodeAction } from "@/app/affiliates/dashboard/claimPromoCode";

describe("claimPromoCodeAction", () => {
  beforeEach(() => claimMock.mockReset());

  it("passes on the refusals the affiliate can fix", async () => {
    claimMock.mockResolvedValue({ ok: false, error: "That code is taken", reason: "taken" });
    expect(await claimPromoCodeAction("BOB")).toEqual({ error: "That code is taken" });
    claimMock.mockResolvedValue({ ok: false, error: "Use 3 to 20 letters or numbers", reason: "format" });
    expect(await claimPromoCodeAction("B")).toEqual({ error: "Use 3 to 20 letters or numbers" });
    claimMock.mockResolvedValue({ ok: false, error: "There is already a code", reason: "hasCode" });
    expect(await claimPromoCodeAction("BOB")).toEqual({ error: "There is already a code" });
    claimMock.mockResolvedValue({ ok: false, error: "Polar refused that code. Try another, or check the program's discount in Polar.", reason: "refused" });
    expect(await claimPromoCodeAction("BOB")).toEqual({ error: "That code can't be used. Try another." });
  });

  it("asks to try again when the provider could not be reached", async () => {
    claimMock.mockResolvedValue({ ok: false, error: "Stripe could not be reached. Try again.", reason: "unreachable" });
    expect(await claimPromoCodeAction("BOB")).toEqual({ error: "Codes aren't available right now. Try again in a minute." });
  });

  it("sends anything else to the program owner, whatever its wording", async () => {
    claimMock.mockResolvedValue({ ok: false, error: "Your Stripe key can't create promo codes.", keyLacksPermission: true });
    expect(await claimPromoCodeAction("BOB")).toEqual({ error: "Codes aren't available right now. Ask Acme." });
    claimMock.mockResolvedValue({ ok: false, error: "That code is taken" });
    expect(await claimPromoCodeAction("BOB")).toEqual({ error: "Codes aren't available right now. Ask Acme." });
  });

  it("answers nothing when the code was made", async () => {
    claimMock.mockResolvedValue({ ok: true });
    expect(await claimPromoCodeAction("BOB")).toBeNull();
  });
});
