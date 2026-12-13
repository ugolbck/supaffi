import { execSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { paymentLinkSale, polarLinkSale, promoCodeSale, sale } from "./provider";
import { email, linkIn } from "./inbox";

// One owner, one product, one affiliate, driven through the real screens:
// setup, onboarding, signup, the affiliate link landing on the merchant's
// site, a purchase, and then what refunds, disputes and self-referrals do to
// the commission. Steps share state, so they run in order.
test.describe.configure({ mode: "serial" });

const OWNER = { email: "owner@example.com", password: "owner-password-123" };
const AFFILIATE = { name: "Alice", email: "alice@example.com", password: "alice-password-123", code: "alice" };
const ADMIN = "https://admin.test";
const PRODUCT_DOMAIN = "https://partners.shop.test";
const SHOP = "https://shop.test";

let owner: Page;
let affiliate: Page;

function setupToken(): string {
  const logs = execSync("docker compose logs app", { cwd: `${import.meta.dirname}/..` }).toString();
  const token = [...logs.matchAll(/setup token: ([A-Za-z0-9_-]{16,})/g)].at(-1)?.[1];
  if (!token) throw new Error("No setup token in the app logs");
  return token;
}

// Moves time forward for the commissions still in their hold, rather than
// waiting thirty days. The worker's next sweep makes them payable.
function endHolds() {
  execSync("docker compose exec -T db psql -U supaffi -d supaffi -v ON_ERROR_STOP=1", {
    cwd: `${import.meta.dirname}/..`,
    input: `UPDATE "Commission" SET "payableAt" = now() - interval '1 minute' WHERE status = 'PENDING' AND "disputeOpenedAt" IS NULL;`,
  });
}

async function newPage(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

// The worker picks webhooks up asynchronously, so a result is waited for by
// reloading, the way an owner would.
async function eventually(page: Page, check: () => Promise<void>) {
  await expect(async () => {
    await page.reload();
    await check();
  }).toPass({ timeout: 60_000, intervals: [1_000, 2_000, 5_000] });
}

test.beforeAll(async ({ browser }) => {
  owner = await newPage(browser);
  affiliate = await newPage(browser);
});

test("owner sets up the instance", async () => {
  await owner.goto(`${ADMIN}/setup`);
  await owner.getByLabel("Setup token").fill(setupToken());
  await owner.getByLabel("Email").fill(OWNER.email);
  await owner.getByLabel("Password", { exact: true }).fill(OWNER.password);
  await owner.getByLabel("Confirm password").fill(OWNER.password);
  await owner.getByRole("button", { name: "Create account" }).click();
  await owner.waitForURL(/\/onboarding/);
});

test("owner onboards a product", async () => {
  await owner.getByLabel("Name").fill("Shop");
  await owner.getByLabel("Website").fill("shop.test");
  await owner.getByRole("button", { name: "Continue" }).click();

  // Proves the product domain gets a certificate through Caddy's on-demand
  // TLS and the app's ask endpoint. The DNS record row cannot pass: it needs
  // a real authoritative nameserver.
  await owner.waitForURL(/\/subdomain$/);
  await expect(owner.getByText("partners.shop.test").first()).toBeVisible();
  await expect(owner.getByText("Secured with HTTPS")).toBeVisible();
  await owner.getByRole("button", { name: "Continue" }).click();

  // The key is checked against Stripe and the webhook endpoint is created
  // there, at the product domain's production URL.
  await owner.waitForURL(/\/payments$/);
  await owner.getByLabel("Paste the key here").fill("rk_test_e2e");
  await owner.getByLabel("Paste the key here").press("Enter");

  await owner.waitForURL(/\/terms$/);
  await owner.getByRole("spinbutton", { name: "Commission" }).fill("30");
  await owner.getByRole("button", { name: "Continue" }).click();

  // The app fetches the merchant's page and finds its own script tag.
  await owner.waitForURL(/\/tracking$/);
  await expect(owner.getByText("Script is live on shop.test")).toBeVisible({ timeout: 90_000 });
  await owner.getByRole("button", { name: "Finish" }).click();
  const live = owner.getByRole("dialog", { name: "Your affiliate program is live" });
  await expect(live.getByText(`${PRODUCT_DOMAIN}/affiliates/signup/shop`)).toBeVisible();
  await live.getByRole("button", { name: "Go to dashboard" }).click();
  await owner.waitForURL(/\/dashboard\/products\/shop/);
});

test("owner connects the product's mail server", async () => {
  await owner.goto(`${ADMIN}/dashboard/products/shop/settings`);
  await owner.getByLabel("Provider").click();
  await owner.getByRole("option", { name: "Other" }).click();
  await owner.getByLabel("Server").fill("mailpit");
  await owner.getByLabel("Port").fill("1025");
  await owner.getByLabel("Send from").fill("affiliates@shop.test");
  await owner.getByRole("button", { name: "Connect" }).click();
  await expect(owner.getByText(`Test email sent to ${OWNER.email}.`)).toBeVisible();
  await expect(owner.getByText("affiliates@shop.test")).toBeVisible();
  await email(OWNER.email, "Shop can send email");
});

test("affiliate signs up on the product domain", async () => {
  await affiliate.goto(`${PRODUCT_DOMAIN}/affiliates/signup/shop`);
  await expect(affiliate.getByText("30%")).toBeVisible();
  await affiliate.getByLabel("Name").fill(AFFILIATE.name);
  await affiliate.getByLabel("Email").fill(AFFILIATE.email);
  await affiliate.getByLabel("Password").fill(AFFILIATE.password);
  await affiliate.getByLabel("Your referral link").fill(AFFILIATE.code);
  await affiliate.getByRole("button", { name: "Get my link" }).click();
  await affiliate.waitForURL(/\/affiliates\/dashboard/);
  await expect(affiliate.getByText(`https://shop.test?via=${AFFILIATE.code}`)).toBeVisible();

  await email(OWNER.email, "Alice joined your affiliate program");
  const welcome = await email(AFFILIATE.email, "Welcome to the Shop affiliate program");
  expect(welcome.text).toContain(`https://shop.test?via=${AFFILIATE.code}`);
  expect(welcome.text).toContain("You earn 30% of every payment.");
});

test("owner pages are not served on the product domain", async ({ browser }) => {
  const visitor = await newPage(browser);
  const res = await visitor.goto(`${PRODUCT_DOMAIN}/dashboard`);
  expect(res?.status()).toBe(404);
});

test("a referred sale earns a commission", async ({ browser }) => {
  const buyer = await newPage(browser);
  const result = await sale(buyer, { via: AFFILIATE.code, email: "buyer@example.com" });
  expect(result.referral).not.toBe("none");
  expect(result.delivered).toEqual([200]);

  await owner.goto(`${ADMIN}/dashboard/products/shop/commissions`);
  await eventually(owner, () => expect(owner.getByRole("cell", { name: "$30.00" })).toBeVisible());
  await affiliate.goto(`${PRODUCT_DOMAIN}/affiliates/dashboard`);
  await eventually(affiliate, () => expect(affiliate.getByText(/30\.00/).first()).toBeVisible());
  await email(OWNER.email, "New sale from Alice");
  await email(AFFILIATE.email, "You earned $30.00");

  saleRefs.referred = result.paymentIntent;
});

test("a sale with no referral earns nothing", async ({ browser }) => {
  const buyer = await newPage(browser);
  const result = await sale(buyer, { email: "direct@example.com" });
  expect(result.referral).toBe("none");
  expect(result.delivered).toEqual([200]);
  // The worker takes webhooks as they arrive; a few seconds is plenty.
  await owner.waitForTimeout(3_000);
  await owner.reload();
  await expect(owner.getByRole("cell", { name: "$30.00" })).toHaveCount(1);
});

const saleRefs: { referred?: string } = {};

test("a full refund voids the commission", async ({ request }) => {
  const res = await request.post("http://127.0.0.1:12111/_test/refund", { data: { payment_intent: saleRefs.referred } });
  expect(res.ok()).toBe(true);
  expect((await res.json()).deliveries.map((d: { status: number }) => d.status)).toEqual([200]);
  await owner.goto(`${ADMIN}/dashboard/products/shop/commissions`);
  await eventually(owner, () => expect(owner.getByRole("cell", { name: "Cancelled" })).toBeVisible());
});

test("a dispute holds the commission", async ({ browser, request }) => {
  const buyer = await newPage(browser);
  const result = await sale(buyer, { via: AFFILIATE.code, email: "disputer@example.com" });
  const res = await request.post("http://127.0.0.1:12111/_test/dispute", { data: { payment_intent: result.paymentIntent } });
  expect(res.ok()).toBe(true);
  // The hold shows in the commission's panel; the list row does not say it.
  // Each try starts from the list, since a panel opened before the dispute
  // arrived covers the row the next try clicks.
  await expect(async () => {
    await owner.goto(`${ADMIN}/dashboard/products/shop/commissions`);
    await owner.getByRole("row").nth(1).getByRole("link").click();
    await expect(owner.getByText("Disputed", { exact: true })).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 60_000, intervals: [1_000, 2_000, 5_000] });
});

test("an affiliate buying through their own link is flagged", async ({ browser }) => {
  const buyer = await newPage(browser);
  await sale(buyer, { via: AFFILIATE.code, email: AFFILIATE.email });
  await owner.goto(`${ADMIN}/dashboard/products/shop/commissions`);
  await eventually(owner, () => expect(owner.getByRole("cell", { name: "To review" })).toBeVisible());
  await email(OWNER.email, "Check a sale from Alice");

  // Confirming it voids the referral's commissions, so it asks first.
  await owner.getByRole("row").filter({ has: owner.getByRole("cell", { name: "To review" }) }).getByRole("link").first().click();
  await owner.getByRole("button", { name: "Confirm self referral" }).click();
  const confirm = owner.getByRole("alertdialog");
  await expect(confirm.getByText("Confirm self referral?")).toBeVisible();
  await confirm.getByRole("button", { name: "Confirm self referral" }).click();
  await expect(owner.getByRole("cell", { name: "To review" })).toHaveCount(0);
});

test("a Payment Link on the merchant's page earns a commission", async ({ browser }) => {
  const buyer = await newPage(browser);
  const result = await paymentLinkSale(buyer, { via: AFFILIATE.code, email: "linkbuyer@example.com", amount: 5000, cardFingerprint: "fp_link_buyer_card" });
  // The script tagged the link with the visitor's referral, and nothing else
  // on the merchant's side did.
  expect(new URL(result.href).searchParams.get("client_reference_id")).toBe(`supaffi_${result.referral}`);
  expect(result.delivered).toEqual([200]);
  // A different amount from every other sale, so this commission is its own.
  await owner.goto(`${ADMIN}/dashboard/products/shop/commissions`);
  // A card of its own, so it is not mistaken for the affiliate buying through
  // their own link.
  await eventually(owner, async () => {
    const row = owner.getByRole("row").filter({ has: owner.getByRole("cell", { name: "$15.00" }) });
    await expect(row).toBeVisible();
    await expect(row.getByRole("cell", { name: "To review" })).toHaveCount(0);
  });
});

test("a promo code earns for its affiliate with no click", async ({ browser }) => {
  // The owner gives the program a discount, picked from their Stripe coupons.
  await owner.goto(`${ADMIN}/dashboard/products/shop/programs`);
  await owner.getByRole("button", { name: "Edit" }).first().click();
  await owner.locator("#program-discount").click();
  await owner.getByRole("option", { name: "Partners · 20% off for 3 months" }).click();
  await owner.getByRole("button", { name: "Save" }).click();
  // Saved: the sheet closes onto the card, which now shows the discount.
  await expect(owner.getByRole("dialog")).toHaveCount(0);
  await expect(owner.getByText("20% off for 3 months")).toBeVisible();

  // The affiliate claims their code from the overview, named for them already.
  await affiliate.goto(`${PRODUCT_DOMAIN}/affiliates/dashboard`);
  const field = affiliate.getByLabel("Your promo code");
  await expect(field).toHaveValue("ALICE20");
  // A name Stripe already has is refused before anything is created.
  await field.fill("partner20");
  await affiliate.getByRole("button", { name: "Create code" }).click();
  await expect(affiliate.getByRole("alert").filter({ hasText: "That code is taken" })).toBeVisible();
  await field.fill("alice20");
  await affiliate.getByRole("button", { name: "Create code" }).click();
  await expect(affiliate.getByText("ALICE20", { exact: true })).toBeVisible();
  await expect(affiliate.getByRole("button", { name: "Create code" })).toHaveCount(0);

  const buyer = await newPage(browser);
  const result = await promoCodeSale(buyer, {
    code: "ALICE20",
    email: "codebuyer@example.com",
    amount: 7000,
    cardFingerprint: "fp_code_buyer_card",
  });
  expect(result.delivered).toEqual([200]);

  // A different amount from every other sale, so this commission is its own.
  await owner.goto(`${ADMIN}/dashboard/products/shop/commissions`);
  await eventually(owner, async () => {
    const row = owner.getByRole("row").filter({ has: owner.getByRole("cell", { name: "$21.00" }) });
    await expect(row).toBeVisible();
    await expect(row.getByRole("cell", { name: "To review" })).toHaveCount(0);
  });

  // The owner turns it off; the affiliate can claim a new one.
  await owner.goto(`${ADMIN}/dashboard/products/shop/affiliates`);
  await owner.getByRole("link", { name: AFFILIATE.name }).first().click();
  const sheet = owner.getByRole("dialog");
  await expect(sheet.getByText("ALICE20")).toBeVisible();
  await sheet.getByRole("button", { name: "Turn off" }).click();
  await owner.getByRole("alertdialog").getByRole("button", { name: "Turn off" }).click();
  await expect(sheet.getByRole("button", { name: "Create code" })).toBeVisible();
  await expect(sheet.getByLabel("New promo code")).toHaveValue("ALICE");
  await expect(sheet.getByRole("listitem").filter({ hasText: "ALICE20" })).toContainText("Off");

  await affiliate.goto(`${PRODUCT_DOMAIN}/affiliates/dashboard/links`);
  await expect(affiliate.getByRole("cell", { name: /ALICE20/ })).toContainText("Off");
});

test("a balance below the minimum waits, then is paid with a PayPal file and a reference", async () => {
  // The payment link sale ($15.00) and the promo code sale ($21.00) clear.
  endHolds();
  await owner.goto(`${ADMIN}/dashboard/products/shop/programs`);
  await owner.getByRole("button", { name: "Edit" }).first().click();
  await owner.getByLabel("Minimum payout").fill("50");
  await owner.getByRole("button", { name: "Save" }).click();
  await expect(owner.getByRole("dialog")).toHaveCount(0);

  await owner.goto(`${ADMIN}/dashboard/products/shop/payouts?tab=below`);
  await eventually(owner, () => expect(owner.getByText("of $50.00 minimum")).toBeVisible());
  await expect(owner.getByRole("row").filter({ hasText: AFFILIATE.name })).toContainText("$36.00");
  // No payout details yet: a payable row says how to get paid.
  await affiliate.goto(`${PRODUCT_DOMAIN}/affiliates/dashboard/commissions`);
  await affiliate.getByRole("link", { name: "Add payout details to get paid" }).first().click();
  await affiliate.waitForURL(/\/affiliates\/dashboard\/payouts$/);
  await affiliate.getByLabel("PayPal").fill("alice@paypal.test");
  await affiliate.getByRole("button", { name: "Save" }).click();
  await expect(affiliate.getByText("Saved")).toBeVisible();
  await affiliate.goto(`${PRODUCT_DOMAIN}/affiliates/dashboard/commissions`);
  await expect(affiliate.getByRole("cell", { name: "Paid once your balance reaches $50.00" }).first()).toBeVisible();

  // Lowered, the same balance is ready.
  await owner.goto(`${ADMIN}/dashboard/products/shop/programs`);
  await owner.getByRole("button", { name: "Edit" }).first().click();
  await owner.getByLabel("Minimum payout").fill("");
  await owner.getByRole("button", { name: "Save" }).click();
  await expect(owner.getByRole("dialog")).toHaveCount(0);

  await owner.goto(`${ADMIN}/dashboard/products/shop/payouts`);
  const row = owner.getByRole("row").filter({ hasText: AFFILIATE.name });
  await expect(row).toContainText("$36.00");
  await row.getByRole("checkbox").click();
  const [download] = await Promise.all([
    owner.waitForEvent("download"),
    owner.getByRole("button", { name: /PayPal file/ }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^paypal-payouts-usd-\d{4}-\d{2}-\d{2}\.csv$/);
  expect(readFileSync(await download.path(), "utf8")).toMatch(
    /^alice@paypal\.test,36\.00,USD,[a-z0-9]+,Shop affiliate commissions,PAYPAL\r\n$/
  );

  await owner.getByRole("button", { name: "Mark paid" }).first().click();
  const dialog = owner.getByRole("dialog");
  await dialog.getByLabel("Reference").fill("PP-E2E-1");
  await dialog.getByLabel("Note").fill("only the owner sees this");
  await dialog.getByRole("button", { name: "Mark paid" }).click();
  await expect(owner.getByText("1 payout recorded.")).toBeVisible();

  await owner.goto(`${ADMIN}/dashboard/products/shop/payouts?tab=paid`);
  await expect(owner.getByRole("row").filter({ hasText: "PP-E2E-1" })).toContainText("$36.00");
  await email(AFFILIATE.email, "Shop paid you $36.00");

  await affiliate.goto(`${PRODUCT_DOMAIN}/affiliates/dashboard/payouts`);
  await expect(affiliate.getByText("PayPal · PP-E2E-1")).toBeVisible();
  await expect(affiliate.getByText("only the owner sees this")).toHaveCount(0);
});

test("an affiliate link fills in the affiliate's code at checkout", async ({ browser, request }) => {
  // The owner has links apply the program's discount.
  await owner.goto(`${ADMIN}/dashboard/products/shop/programs`);
  await owner.getByRole("button", { name: "Edit" }).first().click();
  const sheet = owner.getByRole("dialog");
  await sheet.getByText("Apply automatically").click();
  await sheet.getByRole("button", { name: "Save" }).click();
  await expect(owner.getByRole("dialog")).toHaveCount(0);

  // The owner turned Alice's code off, so her link carries no code and no new
  // one is made in its place.
  const first = await newPage(browser);
  await first.goto(`${SHOP}/?via=${AFFILIATE.code}`);
  await expect(first.getByTestId("payment-link")).toHaveAttribute("href", /client_reference_id=/);
  await expect(first.getByTestId("payment-link")).not.toHaveAttribute("href", /prefilled_promo_code=/);

  // The owner gives her a new code, made in Stripe from the program's coupon.
  await owner.goto(`${ADMIN}/dashboard/products/shop/affiliates`);
  await owner.getByRole("link", { name: AFFILIATE.name }).first().click();
  const panel = owner.getByRole("dialog");
  await expect(panel.getByLabel("New promo code")).toHaveValue("ALICE");
  await panel.getByRole("button", { name: "Create code" }).click();
  await expect(panel.getByText("ALICE", { exact: true })).toBeVisible();

  const buyer = await newPage(browser);
  await buyer.goto(`${SHOP}/?via=${AFFILIATE.code}`);
  const link = buyer.getByTestId("payment-link");
  await expect(link).toHaveAttribute("href", /prefilled_promo_code=ALICE(&|$)/);
  const state = await (await request.get("http://127.0.0.1:12111/_test/state")).json();
  expect(state.promotionCodes.find((p: { code: string }) => p.code === "ALICE")).toMatchObject({
    active: true,
    promotion: { coupon: "coupon_partner" },
    restrictions: { first_time_transaction: true },
  });

  // The code stays on the link on the next page.
  await buyer.goto(SHOP);
  await expect(buyer.getByTestId("payment-link")).toHaveAttribute("href", /prefilled_promo_code=ALICE(&|$)/);

  // Paid with both the referral and the code: one commission, Alice's.
  const href = new URL((await buyer.getByTestId("payment-link").getAttribute("href"))!);
  const res = await request.post("http://127.0.0.1:12111/_test/checkout", {
    data: {
      amount: 9000,
      email: "discount-buyer@example.com",
      client_reference_id: href.searchParams.get("client_reference_id"),
      promotion_code: href.searchParams.get("prefilled_promo_code"),
      cardFingerprint: "fp_discount_buyer_card",
    },
  });
  expect((await res.json()).deliveries.map((d: { status: number }) => d.status)).toEqual([200]);
  await owner.goto(`${ADMIN}/dashboard/products/shop/commissions`);
  await eventually(owner, async () => {
    const rows = owner.getByRole("row").filter({ has: owner.getByRole("cell", { name: "$27.00" }) });
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText(AFFILIATE.name);
    await expect(rows.getByRole("cell", { name: "Flagged" })).toHaveCount(0);
  });

  // Alice sees the code made for her.
  await affiliate.goto(`${PRODUCT_DOMAIN}/affiliates/dashboard`);
  await expect(affiliate.getByText("ALICE", { exact: true })).toBeVisible();

  // An affiliate who never had a code gets one made on their first click,
  // after the click is answered, so the visitor's links carry the referral
  // straight away and the code a moment later.
  const dana = await newPage(browser);
  await dana.goto(`${PRODUCT_DOMAIN}/affiliates/signup/shop`);
  await dana.getByLabel("Name").fill("Dana");
  await dana.getByLabel("Email").fill("dana@example.com");
  await dana.getByLabel("Password").fill("dana-password-123");
  await dana.getByLabel("Your referral link").fill("dana");
  await dana.getByRole("button", { name: "Get my link" }).click();
  await dana.waitForURL(/\/affiliates\/dashboard/);

  const visitor = await newPage(browser);
  await visitor.goto(`${SHOP}/?via=dana`);
  await expect(visitor.getByTestId("payment-link")).toHaveAttribute("href", /client_reference_id=/);
  await expect(visitor.getByTestId("payment-link")).toHaveAttribute("href", /prefilled_promo_code=DANA/);
  const made = (await (await request.get("http://127.0.0.1:12111/_test/state")).json()).promotionCodes.find((p: { code: string }) =>
    p.code.startsWith("DANA")
  );
  expect(made).toMatchObject({ active: true, promotion: { coupon: "coupon_partner" } });
});

test("a first sale bought by another affiliate waits for the owner, who confirms the fraud", async ({ browser }) => {
  // A card of Dana's own, so the card check does not flag it first.
  const buyer = await newPage(browser);
  const result = await paymentLinkSale(buyer, { via: AFFILIATE.code, email: "dana@example.com", amount: 7700, cardFingerprint: "fp_dana_card" });
  expect(result.delivered).toEqual([200]);
  await owner.goto(`${ADMIN}/dashboard/products/shop/commissions`);
  const row = owner.getByRole("row").filter({ hasText: "$23.10" });
  await eventually(owner, () => expect(row.getByRole("cell", { name: "To review" })).toBeVisible());
  // An earlier self referral sent the same subject, so the reason tells them apart.
  await expect(async () => {
    const held = await email(OWNER.email, "Check a sale from Alice");
    expect(held.text).toContain("The buyer is another of your affiliates");
  }).toPass({ timeout: 60_000, intervals: [1_000, 2_000] });

  await row.getByRole("link").first().click();
  await expect(owner.getByText("The buyer is another of your affiliates")).toBeVisible();
  await owner.getByRole("button", { name: "Confirm fraud" }).click();
  const confirm = owner.getByRole("alertdialog");
  await expect(confirm.getByText("Confirm fraud?")).toBeVisible();
  await confirm.getByRole("button", { name: "Confirm fraud" }).click();
  await expect(owner.getByRole("cell", { name: "To review" })).toHaveCount(0);
});

test("a program imported from Rewardful keeps its links and its history", async ({ browser }) => {
  await owner.goto(`${ADMIN}/dashboard/products/shop/settings`);
  await owner.getByRole("button", { name: "Import" }).click();
  await owner.waitForURL(/\/import$/);
  await owner.getByLabel("Rewardful API key").fill("rw_e2e_secret");
  await owner.getByRole("button", { name: "Read my program" }).click();

  // Read by the worker; nothing is written until the owner says so.
  await expect(owner.getByText("Read from Rewardful. Nothing imported yet.")).toBeVisible({ timeout: 60_000 });
  await expect(owner.getByText("$25.00 (1)")).toBeVisible();
  await owner.getByRole("button", { name: "Import", exact: true }).click();
  await expect(owner.getByText("Imported from Rewardful")).toBeVisible({ timeout: 60_000 });

  // What was paid in Rewardful is a payout here, and what was owed is payable.
  await owner.goto(`${ADMIN}/dashboard/products/shop/payouts?tab=paid`);
  await expect(owner.getByRole("row").filter({ hasText: "Paid in Rewardful" })).toContainText("$10.00");
  await owner.goto(`${ADMIN}/dashboard/products/shop/payouts`);
  await expect(owner.getByRole("row").filter({ hasText: "Bob Moved" })).toContainText("$25.00");

  // A link Bob shared from Rewardful still earns for him.
  const buyer = await newPage(browser);
  const result = await sale(buyer, { via: "bob-old", email: "bobs-buyer@example.com" });
  expect(result.referral).not.toBe("none");
  await owner.goto(`${ADMIN}/dashboard/products/shop/commissions`);
  await eventually(owner, () =>
    expect(owner.getByRole("row").filter({ hasText: "Bob Moved" }).filter({ hasText: "$30.00" })).toBeVisible()
  );

  // Told only when the owner invites him.
  await owner.goto(`${ADMIN}/dashboard/products/shop/import`);
  await owner.getByRole("button", { name: "Invite affiliates" }).click();
  await expect(owner.getByText("1 invited.")).toBeVisible();
  const invite = await email("bob@example.com", "Your Shop affiliate account is ready");
  expect(linkIn(invite.text, `${PRODUCT_DOMAIN}/affiliates/password?token=`)).toBeTruthy();
});

// Last: setting a password ends every session the affiliate had.
test("an affiliate who forgot their password gets a link by email", async ({ browser }) => {
  // With email on, the owner's panel only keeps a copied link as a fallback.
  await owner.goto(`${ADMIN}/dashboard/products/shop/affiliates`);
  await owner.getByRole("link", { name: "Alice" }).first().click();
  await expect(owner.getByRole("button", { name: "Get a password link" })).toBeVisible();
  await expect(owner.getByRole("button", { name: "Create password link" })).toHaveCount(0);

  const visitor = await newPage(browser);
  await visitor.goto(`${PRODUCT_DOMAIN}/affiliates/login`);
  await visitor.getByRole("link", { name: "Forgot password?" }).click();
  await visitor.getByText("Set or reset your password").waitFor();
  await visitor.getByLabel("Email").fill(AFFILIATE.email);
  await visitor.getByRole("button", { name: "Email me a link" }).click();
  await expect(visitor.getByText("Check your email")).toBeVisible();

  const reset = await email(AFFILIATE.email, "Set your Shop password");
  expect(reset.text).toContain("within 1 hour");
  const link = linkIn(reset.text, `${PRODUCT_DOMAIN}/affiliates/password?token=`);
  await visitor.goto(link);
  await visitor.getByLabel("New password").fill("alice-new-password-456");
  await visitor.getByRole("button", { name: "Save and log in" }).click();
  await visitor.waitForURL(/\/affiliates\/dashboard/);
});

// After the last step that uses the product domain: the affiliate pages move
// with it.
test("a new subdomain takes the Stripe webhook with it", async ({ request }) => {
  await owner.goto(`${ADMIN}/dashboard/products/shop/settings`);
  await owner.getByLabel("Subdomain").fill("affiliates.shop.test");
  await owner.getByRole("button", { name: "Save" }).click();
  const confirm = owner.getByRole("alertdialog");
  // Cancelling saves nothing, and the next save asks again.
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(owner).toHaveURL(/\/settings$/);
  await owner.getByRole("button", { name: "Save" }).click();
  await expect(confirm).toContainText("partners.shop.test will stop working");
  await expect(confirm).toContainText("Supaffi will point Stripe at the new address.");
  await confirm.getByRole("button", { name: "Change subdomain" }).click();
  await owner.waitForURL(/\/settings\?fresh=dns$/);
  await expect(owner.getByLabel("Subdomain")).toHaveValue("affiliates.shop.test");

  const state = await (await request.get("http://127.0.0.1:12111/_test/state")).json();
  expect(state.endpoints.map((e: { url: string }) => e.url)).toEqual([
    "https://affiliates.shop.test/api/webhooks/stripe",
  ]);

  // A sale arrives at the new address and is accepted with the same secret.
  const res = await request.post("http://127.0.0.1:12111/_test/checkout", {
    data: { amount: 9000, email: "after-move@example.com", cardFingerprint: "fp_after_move" },
  });
  expect((await res.json()).deliveries).toEqual([
    { url: "https://affiliates.shop.test/api/webhooks/stripe", status: 200 },
  ]);
});

// A second product on the same install, selling through Polar: its own
// provider, token, webhook and checkout link, next to the Stripe one above.
const POLAR_DOMAIN = "https://partners.polarshop.test";
let bob: Page;

test("owner onboards a product that sells through Polar", async ({ request }) => {
  await owner.goto(`${ADMIN}/dashboard/products/new`);
  await owner.getByLabel("Name").fill("Polar Shop");
  await owner.getByLabel("Website").fill("polarshop.test");
  await owner.getByLabel("Payments").click();
  await owner.getByRole("option", { name: "Polar" }).click();
  await owner.getByRole("button", { name: "Continue" }).click();

  await owner.waitForURL(/\/subdomain$/);
  await expect(owner.getByText("Secured with HTTPS")).toBeVisible();
  await owner.getByRole("button", { name: "Continue" }).click();

  // The token is checked against Polar and the webhook endpoint is created
  // there, at the product domain's address.
  await owner.waitForURL(/\/payments$/);
  await owner.getByLabel("Paste the token here").fill("polar_oat_e2e");
  await owner.getByLabel("Paste the token here").press("Enter");
  await owner.waitForURL(/\/terms$/);
  const state = await (await request.get("http://127.0.0.1:12112/_test/state")).json();
  expect(state.endpoints.map((e: { url: string; events: string[] }) => [e.url, e.events])).toEqual([
    [`${POLAR_DOMAIN}/api/webhooks/polar`, ["order.paid", "order.refunded", "subscription.revoked"]],
  ]);

  await owner.getByRole("spinbutton", { name: "Commission" }).fill("30");
  await owner.getByRole("button", { name: "Continue" }).click();
  await owner.waitForURL(/\/tracking$/);
  await expect(owner.getByText("Skip this if you only use Polar checkout links.")).toBeVisible();
  await expect(owner.getByText("Script is live on polarshop.test")).toBeVisible({ timeout: 90_000 });
  await owner.getByRole("button", { name: "Finish" }).click();
  const live = owner.getByRole("dialog", { name: "Your affiliate program is live" });
  await expect(live.getByText(`${POLAR_DOMAIN}/affiliates/signup/polar-shop`)).toBeVisible();
  await live.getByRole("button", { name: "Go to dashboard" }).click();
  await owner.waitForURL(/\/dashboard\/products\/polar-shop/);
});

test("a Polar checkout link sale earns, and its refund takes it back", async ({ browser, request }) => {
  bob = await newPage(browser);
  await bob.goto(`${POLAR_DOMAIN}/affiliates/signup/polar-shop`);
  await bob.getByLabel("Name").fill("Bob");
  await bob.getByLabel("Email").fill("bob@example.com");
  await bob.getByLabel("Password").fill("bob-password-123");
  await bob.getByLabel("Your referral link").fill("bob");
  await bob.getByRole("button", { name: "Get my link" }).click();
  await bob.waitForURL(/\/affiliates\/dashboard/);

  const buyer = await newPage(browser);
  const result = await polarLinkSale(buyer, { via: "bob", email: "polar-buyer@example.com", amount: 10000 });
  expect(result.delivered).toEqual([200]);
  await owner.goto(`${ADMIN}/dashboard/products/polar-shop/commissions`);
  await eventually(owner, () => expect(owner.getByRole("cell", { name: "$30.00" })).toBeVisible());

  const refund = await request.post("http://127.0.0.1:12112/_test/refund", { data: { order: result.order } });
  expect((await refund.json()).deliveries.map((d: { status: number }) => d.status)).toEqual([200]);
  await eventually(owner, () => expect(owner.getByRole("cell", { name: "Cancelled" })).toBeVisible());
});

test("a Polar promo code earns for its affiliate with no click", async ({ browser, request }) => {
  // The owner gives the program a discount, picked from their Polar discounts.
  await owner.goto(`${ADMIN}/dashboard/products/polar-shop/programs`);
  await owner.getByRole("button", { name: "Edit" }).first().click();
  await owner.locator("#program-discount").click();
  await owner.getByRole("option", { name: "Partners · 20% off for 3 months" }).click();
  await owner.getByRole("button", { name: "Save" }).click();
  await expect(owner.getByRole("dialog")).toHaveCount(0);
  await expect(owner.getByText("20% off for 3 months")).toBeVisible();

  // The affiliate claims their code. A code Polar already has is refused.
  await bob.goto(`${POLAR_DOMAIN}/affiliates/dashboard`);
  const field = bob.getByLabel("Your promo code");
  await expect(field).toHaveValue("BOB20");
  await field.fill("partner20");
  await bob.getByRole("button", { name: "Create code" }).click();
  await expect(bob.getByRole("alert").filter({ hasText: "That code is taken" })).toBeVisible();
  await field.fill("bob20");
  await bob.getByRole("button", { name: "Create code" }).click();
  await expect(bob.getByText("BOB20", { exact: true })).toBeVisible();

  // The code exists in Polar as a copy of the program's discount.
  let state = await (await request.get("http://127.0.0.1:12112/_test/state")).json();
  const made = state.discounts.find((d: { code: string | null }) => d.code === "BOB20");
  expect(made).toMatchObject({ basis_points: 2000, duration: "repeating", duration_in_months: 3, max_redemptions_per_customer: 1 });

  const buyer = await newPage(browser);
  const res = await buyer.request.post("http://127.0.0.1:12112/_test/order", {
    data: { net_amount: 7000, email: "polar-codebuyer@example.com", discount_code: "BOB20" },
  });
  expect((await res.json()).deliveries.map((d: { status: number }) => d.status)).toEqual([200]);
  await owner.goto(`${ADMIN}/dashboard/products/polar-shop/commissions`);
  await eventually(owner, () => expect(owner.getByRole("cell", { name: "$21.00" })).toBeVisible());

  // Turning it off deletes it in Polar.
  await owner.goto(`${ADMIN}/dashboard/products/polar-shop/affiliates`);
  await owner.getByRole("link", { name: "Bob" }).first().click();
  const sheet = owner.getByRole("dialog");
  await sheet.getByRole("button", { name: "Turn off" }).click();
  await owner.getByRole("alertdialog").getByRole("button", { name: "Turn off" }).click();
  await expect(sheet.getByRole("button", { name: "Create code" })).toBeVisible();
  state = await (await request.get("http://127.0.0.1:12112/_test/state")).json();
  expect(state.discounts.find((d: { id: string }) => d.id === made.id).deleted).toBe(true);
});

test("a Polar checkout link fills in the affiliate's code", async ({ browser, request }) => {
  await owner.goto(`${ADMIN}/dashboard/products/polar-shop/programs`);
  await owner.getByRole("button", { name: "Edit" }).first().click();
  await owner.getByRole("dialog").getByText("Apply automatically").click();
  await owner.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(owner.getByRole("dialog")).toHaveCount(0);

  // Bob's code was turned off, so his link carries none until the owner gives
  // him a new one, made in Polar from the program's discount.
  const first = await newPage(browser);
  await first.goto("https://polarshop.test/?via=bob");
  await expect(first.getByTestId("polar-link")).toHaveAttribute("href", /reference_id=/);
  await expect(first.getByTestId("polar-link")).not.toHaveAttribute("href", /discount_code=/);

  await owner.goto(`${ADMIN}/dashboard/products/polar-shop/affiliates`);
  await owner.getByRole("link", { name: "Bob" }).first().click();
  const panel = owner.getByRole("dialog");
  await panel.getByLabel("New promo code").fill("BOB");
  await panel.getByRole("button", { name: "Create code" }).click();
  await expect(panel.getByText("BOB", { exact: true })).toBeVisible();

  const buyer = await newPage(browser);
  await buyer.goto("https://polarshop.test/?via=bob");
  const link = buyer.getByTestId("polar-link");
  await expect(link).toHaveAttribute("href", /discount_code=BOB(&|$)/);
  const state = await (await request.get("http://127.0.0.1:12112/_test/state")).json();
  expect(state.discounts.find((d: { code: string | null; deleted?: boolean }) => d.code === "BOB" && !d.deleted)).toMatchObject({
    basis_points: 2000,
    max_redemptions_per_customer: 1,
  });

  // Paid with both the reference and the code: one commission, Bob's.
  const href = new URL((await link.getAttribute("href"))!);
  const res = await buyer.request.post("http://127.0.0.1:12112/_test/order", {
    data: {
      net_amount: 8000,
      email: "polar-discount-buyer@example.com",
      reference_id: href.searchParams.get("reference_id"),
      discount_code: href.searchParams.get("discount_code"),
    },
  });
  expect((await res.json()).deliveries.map((d: { status: number }) => d.status)).toEqual([200]);
  await owner.goto(`${ADMIN}/dashboard/products/polar-shop/commissions`);
  await eventually(owner, async () => {
    const rows = owner.getByRole("row").filter({ has: owner.getByRole("cell", { name: "$24.00" }) });
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Bob");
  });
});

// The MCP endpoint, called from the owner's browser through Caddy as an
// assistant would call it. Raw JSON-RPC, so the test needs no MCP client.
async function mcp(key: string, method: string, params: unknown = {}) {
  return owner.evaluate(
    async ({ key, method, params }) => {
      const res = await fetch("/api/mcp", {
        method: "POST",
        credentials: "omit",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (res.status !== 200) return { status: res.status, body: null };
      // A JSON body, or one server-sent event carrying it.
      const text = await res.text();
      const data = text.startsWith("{") ? text : text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("");
      return { status: res.status, body: JSON.parse(data) };
    },
    { key, method, params }
  );
}

async function tool(key: string, name: string, args: Record<string, unknown> = {}) {
  const res = await mcp(key, "tools/call", { name, arguments: args });
  const result = res.body?.result;
  return { status: res.status, isError: result?.isError === true || !!res.body?.error, data: result && !result.isError ? JSON.parse(result.content[0].text) : null };
}

async function newKey(name: string, access: "Read" | "Read & write"): Promise<string> {
  await owner.goto(`${ADMIN}/dashboard/mcp`);
  await owner.getByRole("button", { name: "New key" }).click();
  const dialog = owner.getByRole("dialog");
  await dialog.getByLabel("Name").fill(name);
  if (access !== "Read") {
    await dialog.getByLabel("Access").click();
    await owner.getByRole("option", { name: access }).click();
  }
  await dialog.getByRole("button", { name: "Create key" }).click();
  const key = (await dialog.locator("span.font-mono").first().textContent())?.trim() ?? "";
  expect(key).toMatch(/^spf_/);
  await dialog.getByRole("button", { name: "Done" }).click();
  return key;
}

test("an AI assistant reads the program with a read only key, and loses it when revoked", async () => {
  const key = await newKey("Reports", "Read");

  const init = await mcp(key, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
  expect(init.status).toBe(200);
  expect(init.body.result.serverInfo.name).toBe("supaffi");

  const products = await tool(key, "list_products");
  expect(products.data.map((p: { slug: string }) => p.slug)).toContain("shop");
  const affiliates = await tool(key, "list_affiliates", { product: "shop" });
  expect(affiliates.data.affiliates.map((a: { email: string }) => a.email)).toContain(AFFILIATE.email);
  const report = await tool(key, "get_report", { product: "shop", range: "30d" });
  expect(report.data.sales).toBeGreaterThan(0);

  // No write tools for a read only key.
  expect((await tool(key, "create_program", { product: "shop" })).isError).toBe(true);

  await owner.goto(`${ADMIN}/dashboard/mcp`);
  await owner.getByRole("row", { name: /Reports/ }).getByRole("button", { name: "Revoke" }).click();
  await owner.getByRole("alertdialog").getByRole("button", { name: "Revoke key" }).click();
  // The open dialog hides the table from the accessibility tree, so the row
  // only counts as gone once the dialog is.
  await expect(owner.getByRole("alertdialog")).toHaveCount(0);
  await expect(owner.getByRole("row", { name: /Reports/ })).toHaveCount(0);
  expect((await mcp(key, "tools/list")).status).toBe(401);
});

test("an AI assistant with a read & write key creates a program the owner then sees", async () => {
  const key = await newKey("Agent", "Read & write");
  const created = await tool(key, "create_program", {
    product: "shop",
    name: "Creators",
    commissionRatePercent: 40,
    duration: "ONE_TIME",
    attributionWindowDays: 30,
    holdingPeriodDays: 14,
    signupOpen: false,
  });
  expect(created.data.created.slug).toBe("creators");
  await owner.goto(`${ADMIN}/dashboard/products/shop/programs`);
  await expect(owner.getByText("Creators")).toBeVisible();
});

test("an AI assistant invites someone to a closed program, and they join from the email", async ({ browser }) => {
  const key = await newKey("Inviter", "Read & write");
  const invited = await tool(key, "invite_affiliate", { product: "shop", program: "creators", email: "carol@example.com" });
  expect(invited.data).toMatchObject({ invited: "carol@example.com", program: "Creators", emailed: true });

  const invite = await email("carol@example.com", "Shop invites you to its affiliate program");
  expect(invite.text).toContain("40% of the first payment");
  const carol = await newPage(browser);
  // On the product's current affiliate domain, which an earlier step moved.
  const link = invite.text.match(/https:\/\/\S+\/affiliates\/signup\/creators\?invite=\S+/)?.[0];
  expect(link).toBeTruthy();
  await carol.goto(link!);
  await expect(carol.getByLabel("Email")).toHaveValue("carol@example.com");
  await carol.getByLabel("Name").fill("Carol");
  await carol.getByLabel("Password").fill("carol-password-123");
  await carol.getByRole("button", { name: "Get my link" }).click();
  await carol.waitForURL(/\/affiliates\/dashboard/);

  // Without the invite the program stays closed.
  const stranger = await newPage(browser);
  await stranger.goto(new URL("/affiliates/signup/creators", link).toString());
  await expect(stranger.getByText("Invite only")).toBeVisible();
  await expect(stranger.getByText("Ask Shop for an invite.")).toBeVisible();
  // A broken or expired invite says so, with the way in for someone who already signed up.
  await stranger.goto(`${new URL("/affiliates/signup/creators", link).toString()}?invite=i1.x.y.z`);
  await expect(stranger.getByText("This invite no longer works")).toBeVisible();
  await expect(stranger.getByRole("button", { name: "Log in" })).toBeVisible();
  // The same invite again, once used, is a login.
  await stranger.goto(link!);
  await expect(stranger.getByRole("button", { name: "Log in" })).toBeVisible();
  await expect(stranger.getByRole("button", { name: "Get my link" })).toHaveCount(0);
});

test("an AI assistant signs in and the owner approves it", async ({ browser }) => {
  const discovered = await owner.evaluate(async () => (await fetch("/.well-known/oauth-protected-resource")).json());
  expect(discovered).toMatchObject({ resource: `${ADMIN}/api/mcp`, authorization_servers: [ADMIN] });

  const redirect = `${SHOP}/oauth/callback`;
  const client = await owner.evaluate(
    async (redirect) =>
      (await fetch("/api/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "E2E Assistant", redirect_uris: [redirect] }),
      })).json(),
    redirect
  );
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = new URL(`${ADMIN}/dashboard/mcp/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "e2e-state",
    scope: "read",
  })) authorize.searchParams.set(k, v);

  // Logged out, the approval page sends the owner through login and back.
  const fresh = await newPage(browser);
  await fresh.goto(authorize.toString());
  await fresh.waitForURL(/\/login\?next=/);
  await fresh.getByLabel("Email").fill(OWNER.email);
  await fresh.getByLabel("Password").fill(OWNER.password);
  await fresh.getByRole("button", { name: "Log in" }).click();
  await expect(fresh.getByRole("heading", { name: "Connect an assistant to Supaffi?" })).toBeVisible();
  await expect(fresh.getByText("E2E Assistant")).toBeVisible();
  await expect(fresh.getByText(redirect)).toBeVisible();
  await fresh.getByRole("button", { name: "Allow" }).click();
  await fresh.waitForURL((url) => url.href.startsWith(redirect));
  const back = new URL(fresh.url());
  expect(back.searchParams.get("state")).toBe("e2e-state");

  const token = await owner.evaluate(
    async (form) =>
      (await fetch("/api/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) })).json(),
    { grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: client.client_id, redirect_uri: redirect, code_verifier: verifier }
  );
  expect(token).toMatchObject({ token_type: "Bearer", scope: "read" });
  expect((await tool(token.access_token, "list_programs", { product: "shop" })).data.length).toBeGreaterThan(0);

  await owner.goto(`${ADMIN}/dashboard/mcp`);
  await expect(owner.getByRole("row", { name: /E2E Assistant Signed in/ })).toBeVisible();
});

// The product's affiliate domain since "a new subdomain takes the Stripe
// webhook with it".
const MOVED_DOMAIN = "https://affiliates.shop.test";

async function applyTo(page: Page, person: { name: string; email: string; code: string }) {
  await page.goto(`${MOVED_DOMAIN}/affiliates/signup/shop`);
  await page.getByLabel("Name").fill(person.name);
  await page.getByLabel("Email").fill(person.email);
  await page.getByLabel("Password").fill(`${person.code}-password-123`);
  await page.getByLabel("Your referral link").fill(person.code);
  await page.getByRole("button", { name: "Get my link" }).click();
  await page.waitForURL(/\/affiliates\/application$/);
}

test("a program that approves new affiliates holds each application for the owner", async ({ browser }) => {
  await owner.goto(`${ADMIN}/dashboard/products/shop/programs`);
  await owner.getByRole("button", { name: "Edit" }).first().click();
  const sheet = owner.getByRole("dialog");
  await sheet.getByText("Approve new affiliates").click();
  await sheet.getByRole("button", { name: "Save" }).click();
  await expect(owner.getByRole("dialog")).toHaveCount(0);

  // Erin applies, waits with nothing to share, and the owner hears of it.
  const erin = await newPage(browser);
  await applyTo(erin, { name: "Erin", email: "erin@example.com", code: "erin" });
  await expect(erin.getByText("Your application is in")).toBeVisible();
  await erin.goto(`${MOVED_DOMAIN}/affiliates/dashboard`);
  await erin.waitForURL(/\/affiliates\/application$/);
  const applied = await email(OWNER.email, "Erin applied to your affiliate program");
  expect(applied.text).toContain("erin@example.com applied to");

  // The owner approves her from the list, and she gets her link.
  await owner.goto(`${ADMIN}/dashboard/products/shop/affiliates`);
  const row = owner.getByRole("row", { name: /Erin/ });
  await expect(row.getByText("Waiting")).toBeVisible();
  await row.getByRole("button", { name: "Approve" }).click();
  await expect(owner.getByRole("row", { name: /Erin/ }).getByText("Waiting")).toHaveCount(0);
  const welcome = await email("erin@example.com", "Welcome to the Shop affiliate program");
  expect(welcome.text).toContain("https://shop.test?via=erin");
  await erin.goto(`${MOVED_DOMAIN}/affiliates/dashboard`);
  await expect(erin.getByText("https://shop.test?via=erin")).toBeVisible();

  // Frank applies and is declined. He is told, with no reason, and his
  // application moves to the declined list.
  const frank = await newPage(browser);
  await applyTo(frank, { name: "Frank", email: "frank@example.com", code: "frank" });
  await email(OWNER.email, "Frank applied to your affiliate program");
  await owner.goto(`${ADMIN}/dashboard/products/shop/affiliates`);
  await owner.getByRole("row", { name: /Frank/ }).getByRole("button", { name: "Decline" }).click();
  await expect(owner.getByRole("row", { name: /Frank/ })).toHaveCount(0);
  await email("frank@example.com", "Your application to the Shop affiliate program");
  await frank.reload();
  await expect(frank.getByText("Your application was not accepted")).toBeVisible();

  await owner.getByRole("button", { name: "Affiliates", exact: true }).click();
  await owner.getByRole("menuitem", { name: "Declined" }).click();
  await expect(owner.getByRole("row", { name: /Frank/ }).getByText("Declined")).toBeVisible();
});
