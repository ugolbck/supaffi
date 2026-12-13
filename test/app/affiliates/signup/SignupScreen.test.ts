import { describe, it, expect } from "vitest";
import { durationTerm, formatRate, tiersLine } from "@/app/affiliates/signup/[program]/SignupScreen";

describe("durationTerm", () => {
  it("reads as an ongoing payment for FOREVER", () => {
    expect(
      durationTerm({ rate: 20, durationType: "FOREVER", durationMonths: null })
    ).toEqual({ rateHint: "of every payment", value: "Every payment", hint: "as long as the customer pays" });
  });

  it("counts the months for FIXED_MONTHS", () => {
    expect(
      durationTerm({ rate: 20, durationType: "FIXED_MONTHS", durationMonths: 6 })
    ).toEqual({ rateHint: "of every payment for 6 months", value: "6 months", hint: "from the customer's first payment" });
  });

  it("never falls through to one-time wording for FIXED_MONTHS, even without a month count", () => {
    const result = durationTerm({
      rate: 20,
      durationType: "FIXED_MONTHS",
      durationMonths: null,
    });
    expect(result.value).not.toBe("First payment");
    expect(result.rateHint).toBe("of every payment for a set period");
  });

  it("reads as a single payment for ONE_TIME", () => {
    expect(
      durationTerm({ rate: 20, durationType: "ONE_TIME", durationMonths: null })
    ).toEqual({ rateHint: "of the first payment", value: "First payment", hint: "one commission per customer" });
  });
});

describe("formatRate", () => {
  it("drops trailing zeros", () => {
    expect(formatRate(20)).toBe("20%");
    expect(formatRate(12.5)).toBe("12.5%");
  });
});

describe("tiersLine", () => {
  it("shows the tiers when the program has any", () => {
    expect(
      tiersLine({ rate: 20, durationType: "FOREVER", durationMonths: null, tiers: "30% from 10 paying customers · 35% from 25" })
    ).toBe("Earn more as you bring more paying customers: 30% from 10 paying customers · 35% from 25.");
  });

  it("shows nothing without tiers", () => {
    expect(tiersLine({ rate: 20, durationType: "FOREVER", durationMonths: null })).toBeNull();
    expect(tiersLine({ rate: 20, durationType: "FOREVER", durationMonths: null, tiers: null })).toBeNull();
  });
});
