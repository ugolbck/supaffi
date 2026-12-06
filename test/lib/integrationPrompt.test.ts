import { describe, it, expect } from "vitest";
import { trackingScriptPrompt, checkoutPrompt } from "@/lib/integrationPrompt";
import { checkoutGuideFor } from "@/lib/checkoutGuide";

describe("trackingScriptPrompt", () => {
  it("carries the snippet and the site it belongs on", () => {
    const prompt = trackingScriptPrompt({
      websiteUrl: "https://instantgradient.com",
      scriptTag: '<script src="https://affiliates.instantgradient.com/track.js" async></script>',
    });
    expect(prompt).toContain("https://instantgradient.com");
    expect(prompt).toContain("track.js");
    // Written at an assistant, not at a colleague.
    expect(prompt).not.toMatch(/developer/i);
  });
});

describe("checkoutPrompt", () => {
  it("carries the snippet and protects metadata already there", () => {
    const prompt = checkoutPrompt({ guide: checkoutGuideFor("STRIPE") });
    expect(prompt).toContain("stripe.checkout.sessions.create");
    expect(prompt).toContain("already being set");
  });

  it("tells a Payment Links site there is nothing to change", () => {
    const prompt = checkoutPrompt({ guide: checkoutGuideFor("STRIPE") });
    expect(prompt).toContain("Payment Links, buy buttons or pricing tables, change nothing here");
  });

  it("says how to apply an affiliate's discount, and to go on without it if refused", () => {
    expect(checkoutPrompt({ guide: checkoutGuideFor("STRIPE") })).toContain("`discounts: [{ promotion_code: ref }]`");
    expect(checkoutPrompt({ guide: checkoutGuideFor("POLAR") })).toContain("`discount_id: ref`");
    expect(checkoutPrompt({ guide: checkoutGuideFor("POLAR") })).toContain("__supaffi_discount");
    // Only the code that came with this visitor's referral, never one left from another affiliate.
    expect(checkoutPrompt({ guide: checkoutGuideFor("POLAR") })).toContain("`token` equals the __supaffi_referral cookie");
    expect(checkoutPrompt({ guide: checkoutGuideFor("STRIPE") })).toContain("create the session again without it");
  });

  it("speaks Polar to a Polar product", () => {
    const prompt = checkoutPrompt({ guide: checkoutGuideFor("POLAR") });
    expect(prompt).toContain("polar.checkouts.create");
    expect(prompt).toContain("Polar checkout links, change nothing here");
    expect(prompt).not.toMatch(/stripe/i);
  });
});
