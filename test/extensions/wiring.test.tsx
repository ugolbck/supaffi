// Every hook is read where it says it is. Each test installs a fake and checks
// that its effect reaches the page, so dropping a call site fails here even
// though no build is present in this repo.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

const session = { user: { id: "owner-1", role: "owner", email: "o@example.com" } };

beforeEach(() => {
  vi.resetModules();
  vi.doMock("next/navigation", () => ({
    redirect: (url: string) => {
      throw new Error(`redirect:${url}`);
    },
    notFound: () => {
      throw new Error("notFound");
    },
  }));
  vi.doMock("@/lib/auth", () => ({ auth: async () => session }));
  vi.doUnmock("@/extensions/installed");
  vi.doUnmock("@/extensions/installed-static");
});

function install(installed: object, installedStatic: object = {}) {
  vi.doMock("@/extensions/installed", () => ({ installed }));
  vi.doMock("@/extensions/installed-static", () => ({ installedStatic }));
}

async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return (error as Error).message;
  }
  return "rendered";
}

describe("owners.signupPath", () => {
  beforeEach(() => {
    vi.doMock("@/lib/owner", () => ({ ownerExists: async () => false }));
  });

  it("sends an empty instance to the setup wizard by default", async () => {
    const { default: Home } = await import("@/app/page");
    expect(await outcome(Home)).toBe("redirect:/setup");
  });

  it("sends an empty instance to signup when set", async () => {
    install({}, { owners: { signupPath: "/signup" } });
    const { default: Home } = await import("@/app/page");
    expect(await outcome(Home)).toBe("redirect:/signup");
    const { default: Login } = await import("@/app/login/page");
    expect(await outcome(Login)).toBe("redirect:/signup");
  });

  it("removes the setup wizard when set", async () => {
    install({}, { owners: { signupPath: "/signup" } });
    const { default: Setup } = await import("@/app/setup/page");
    expect(await outcome(Setup)).toBe("notFound");
  });
});

// Outside the describe above: its beforeEach mocks @/lib/owner with no Owner,
// and a second mock of the same module before the next import races it.
// Vitest resolves the mocks queued since the last import in parallel, so
// either factory could win, and this test failed now and then on CI.
describe("owners.signupPath on the login page", () => {
  it("links the login page to signup when set, and not by default", async () => {
    vi.doMock("@/lib/owner", () => ({ ownerExists: async () => true }));
    vi.doMock("@/app/login/LoginForm", () => ({ LoginForm: () => null }));
    const { default: Login } = await import("@/app/login/page");
    expect(renderToStaticMarkup((await Login()) as ReactElement)).not.toContain("/signup");

    vi.resetModules();
    install({}, { owners: { signupPath: "/signup" } });
    const { default: OpenLogin } = await import("@/app/login/page");
    expect(renderToStaticMarkup((await OpenLogin()) as ReactElement)).toContain('href="/signup"');
  });
});

describe("owners.passwordResetPath", () => {
  it("links the login page to it when set, and not by default", async () => {
    vi.doMock("@/lib/owner", () => ({ ownerExists: async () => true }));
    vi.doMock("@/app/login/LoginForm", () => ({ LoginForm: () => null }));
    const { default: Login } = await import("@/app/login/page");
    expect(renderToStaticMarkup((await Login()) as ReactElement)).not.toContain("Forgot password?");

    vi.resetModules();
    install({}, { owners: { passwordResetPath: "/reset" } });
    const { default: LinkedLogin } = await import("@/app/login/page");
    const html = renderToStaticMarkup((await LinkedLogin()) as ReactElement);
    expect(html).toContain('href="/reset"');
    expect(html).toContain("Forgot password?");
  });
});

describe("dashboard.gate", () => {
  it("redirects the dashboard and onboarding before anything else loads", async () => {
    const listMerchantsForOwner = vi.fn();
    vi.doMock("@/lib/merchant", () => ({ listMerchantsForOwner }));
    install({ dashboard: { gate: async (ownerId: string) => ({ redirect: `/elsewhere/${ownerId}` }) } });

    const { default: DashboardLayout } = await import("@/app/dashboard/layout");
    expect(await outcome(() => DashboardLayout({ children: null }))).toBe("redirect:/elsewhere/owner-1");
    expect(listMerchantsForOwner).not.toHaveBeenCalled();

    const { default: OnboardingLayout } = await import("@/app/onboarding/layout");
    expect(await outcome(() => OnboardingLayout({ children: null }))).toBe("redirect:/elsewhere/owner-1");
  });

  it("is not asked about an affiliate session", async () => {
    vi.doMock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "a1", role: "affiliate" } }) }));
    const gate = vi.fn(async () => ({}));
    install({ dashboard: { gate } });
    const { default: DashboardLayout } = await import("@/app/dashboard/layout");
    expect(await outcome(() => DashboardLayout({ children: null }))).toBe("redirect:/login");
    expect(gate).not.toHaveBeenCalled();
  });
});

describe("dashboard.banner, instance.showInfo and instance.feedbackUrl in the shell", () => {
  beforeEach(() => {
    vi.doMock("@/lib/merchant", () => ({
      listMerchantsForOwner: async () => [{ id: "m1", slug: "acme", name: "Acme", domain: "a.acme.com", onboardingCompletedAt: null }],
    }));
    vi.doMock("@/lib/commission", () => ({ getCommissionTotals: async () => [] }));
    vi.doMock("@/lib/tracking", () => ({ getTrackingStatus: async () => null }));
    vi.doMock("@/lib/analytics", () => ({ countPayouts: async () => 0 }));
    vi.doMock("@/components/ui/sidebar", () => ({
      SidebarProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
      SidebarInset: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
      SidebarTrigger: () => null,
    }));
    vi.doMock("@/app/dashboard/AppSidebar", () => ({
      AppSidebar: ({ version, feedbackUrl }: { version: string | null; feedbackUrl: string | null }) => (
        <nav>
          version:{String(version)} feedback:{String(feedbackUrl)}
        </nav>
      ),
    }));
  });

  it("render no banner and pass the version by default", async () => {
    const { default: DashboardLayout } = await import("@/app/dashboard/layout");
    const html = renderToStaticMarkup((await DashboardLayout({ children: <p>page</p> })) as ReactElement);
    const { installedVersion } = await import("@/lib/version");
    expect(html).toContain(`version:${installedVersion()}`);
    expect(html).toContain("feedback:https://github.com/ugolbck/supaffi/issues/new/choose");
    expect(html).toContain("<main><div");
    expect(html).toContain("<p>page</p>");
  });

  it("render the installed banner above the page and hide the version", async () => {
    install({ dashboard: { banner: async () => <p>Installed banner</p> } }, { instance: { showInfo: false } });
    const { default: DashboardLayout } = await import("@/app/dashboard/layout");
    const html = renderToStaticMarkup((await DashboardLayout({ children: <p>page</p> })) as ReactElement);
    expect(html.indexOf("Installed banner")).toBeGreaterThan(-1);
    expect(html.indexOf("Installed banner")).toBeLessThan(html.indexOf("page"));
    expect(html).toContain("version:null");
  });

  it("point the feedback link where installed, or hide it", async () => {
    install({}, { instance: { feedbackUrl: "https://example.com/feedback" } });
    const { default: DashboardLayout } = await import("@/app/dashboard/layout");
    expect(renderToStaticMarkup((await DashboardLayout({ children: null })) as ReactElement)).toContain(
      "feedback:https://example.com/feedback"
    );

    vi.resetModules();
    install({}, { instance: { feedbackUrl: null } });
    const { default: HiddenLayout } = await import("@/app/dashboard/layout");
    expect(renderToStaticMarkup((await HiddenLayout({ children: null })) as ReactElement)).toContain("feedback:null");
  });
});

describe("owners.canUse in the dashboard shell", () => {
  it("renders a refused Owner the shell with no products, counts or banner", async () => {
    const listMerchantsForOwner = vi.fn(async () => [{ id: "m1", slug: "acme", name: "Acme", domain: "a.acme.com" }]);
    const getCommissionTotals = vi.fn(async () => []);
    const banner = vi.fn(async () => <p>Installed banner</p>);
    vi.doMock("@/lib/merchant", () => ({ listMerchantsForOwner }));
    vi.doMock("@/lib/commission", () => ({ getCommissionTotals }));
    vi.doMock("@/components/ui/sidebar", () => ({
      SidebarProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
      SidebarInset: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
      SidebarTrigger: () => null,
    }));
    vi.doMock("@/app/dashboard/AppSidebar", () => ({
      AppSidebar: ({ merchants, counts }: { merchants: unknown[]; counts: object }) => (
        <nav>products:{merchants.length} counts:{Object.keys(counts).length}</nav>
      ),
    }));
    install({ owners: { canUse: async () => false }, dashboard: { banner } });

    const { default: DashboardLayout } = await import("@/app/dashboard/layout");
    const html = renderToStaticMarkup((await DashboardLayout({ children: <p>page</p> })) as ReactElement);
    expect(html).toContain("products:0 counts:0");
    expect(html).toContain("<p>page</p>");
    expect(html).not.toContain("Installed banner");
    expect(listMerchantsForOwner).not.toHaveBeenCalled();
    expect(getCommissionTotals).not.toHaveBeenCalled();
    expect(banner).not.toHaveBeenCalled();
  });
});

describe("account.sections and instance.showInfo", () => {
  beforeEach(() => {
    vi.doMock("@/lib/owner", () => ({ getOwnerEmail: async () => null }));
    vi.doMock("@/app/dashboard/account/AccountForms", () => ({ EmailForm: () => null, PasswordForm: () => null }));
  });

  it("show the instance panel and nothing extra by default", async () => {
    const { default: Account } = await import("@/app/dashboard/account/page");
    const html = renderToStaticMarkup((await Account()) as ReactElement);
    expect(html).toContain("Update check");

    const { updateCheckEnabled } = await import("@/lib/version");
    expect(updateCheckEnabled()).toBe(process.env.SUPAFFI_UPDATE_CHECK?.trim().toLowerCase() !== "off");
  });

  it("render installed sections and hide the instance panel", async () => {
    install(
      { account: { sections: async () => [<p key="x">Extra section</p>] } },
      { instance: { showInfo: false } }
    );
    const { default: Account } = await import("@/app/dashboard/account/page");
    const html = renderToStaticMarkup((await Account()) as ReactElement);
    expect(html).toContain("Extra section");
    expect(html).not.toContain("Update check");

    const { updateCheckEnabled } = await import("@/lib/version");
    expect(updateCheckEnabled()).toBe(false);
  });
});

describe("domains.requireOwnershipProof", () => {
  async function askedWhere(): Promise<unknown> {
    let where: unknown;
    vi.doMock("@/lib/db", () => ({
      db: {
        merchant: {
          findFirst: async (args: { where: unknown }) => {
            where = args.where;
            return null;
          },
        },
      },
    }));
    const { GET } = await import("@/app/api/internal/domain-check/route");
    const { NextRequest } = await import("next/server");
    await GET(
      new NextRequest("http://app:3000/api/internal/domain-check?domain=affiliates.example.com", {
        headers: { "x-forwarded-for": "172.18.0.3" },
      })
    );
    return where;
  }

  it("lets the certificate check approve any saved domain by default", async () => {
    expect(await askedWhere()).toEqual({ domain: "affiliates.example.com" });
  });

  it("makes the certificate check approve only a proven domain when set", async () => {
    install({}, { domains: { requireOwnershipProof: true } });
    expect(await askedWhere()).toEqual({
      OR: [
        { domain: "affiliates.example.com", domainVerifiedAt: { not: null } },
        { previousDomain: "affiliates.example.com" },
      ],
    });
  });
});

describe("domains.reserved", () => {
  const input = (domain: string) => ({ name: "Docs", domain, websiteUrl: "https://example.com" });

  it("reserves nothing by default", async () => {
    const { validateProductInput } = await import("@/lib/productValidation");
    expect(validateProductInput(input("affiliates.example.com"))).toBeNull();
  });

  it("refuses a listed domain and every name under it when set", async () => {
    install({}, { domains: { reserved: ["example.com"] } });
    const { validateProductInput } = await import("@/lib/productValidation");
    expect(validateProductInput(input("example.com"))).toBe("That address is reserved. Pick another one.");
    expect(validateProductInput(input("affiliates.example.com"))).toBe("That address is reserved. Pick another one.");
    expect(validateProductInput(input("notexample.com"))).toBeNull();
  });
});

describe("owners.canUse", () => {
  const createMerchant = vi.fn(async () => ({ slug: "acme" }));
  const getMerchantForOwner = vi.fn(async () => ({ id: "m1", name: "Acme" }));
  const deleteMerchant = vi.fn(async () => {});
  const markPayoutsPaid = vi.fn(async () => ({ payouts: 0, skipped: 0, alreadyPaid: 0, alreadyPaidAt: null, error: null }));
  const product = { id: "m1", slug: "acme" };

  function form(fields: Record<string, string>): FormData {
    const data = new FormData();
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    return data;
  }

  // Product create, a settings change and a payout: one write from each
  // corner of the dashboard.
  const writes = {
    createProduct: async () =>
      (await import("@/app/onboarding/productAction")).createProductAction(
        { error: "" },
        form({ name: "Acme", websiteUrl: "https://acme.com" })
      ),
    deleteProduct: async () =>
      (await import("@/app/dashboard/products/[product]/settings/settingsActions")).deleteProductAction(
        product,
        { error: "" },
        form({ confirm: "Acme" })
      ),
    payout: async () =>
      (await import("@/app/dashboard/products/[product]/payouts/payoutActions")).markPayoutsPaidAction(
        product,
        { tab: "ready", currency: null, method: null },
        [],
        "",
        form({})
      ),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.doMock("next/cache", () => ({ revalidatePath: vi.fn() }));
    vi.doMock("@/lib/merchant", () => ({ createMerchant, getMerchantForOwner, deleteMerchant, listMerchantsForOwner: vi.fn() }));
    vi.doMock("@/lib/commission", () => ({ markPayoutsPaid, STALE_PAGE: "stale" }));
  });

  it("lets every Owner through by default", async () => {
    expect(await outcome(writes.createProduct)).toBe("redirect:/onboarding/acme/subdomain");
    expect(await outcome(writes.deleteProduct)).toBe("redirect:/dashboard");
    expect(await outcome(writes.payout)).toBe("redirect:/dashboard/products/acme/payouts");
    expect(createMerchant).toHaveBeenCalledWith("owner-1", expect.anything());
    expect(deleteMerchant).toHaveBeenCalledWith("owner-1", "m1");
    expect(markPayoutsPaid).toHaveBeenCalledWith("owner-1", "m1", [], "", { reference: null, note: null });
  });

  it("sends a refused Owner where the gate does, before any action writes", async () => {
    const canUse = vi.fn(async () => false);
    install({ owners: { canUse }, dashboard: { gate: async () => ({ redirect: "/elsewhere" }) } });
    for (const write of Object.values(writes)) expect(await outcome(write)).toBe("redirect:/elsewhere");
    expect(canUse).toHaveBeenCalledWith("owner-1");
    expect(createMerchant).not.toHaveBeenCalled();
    expect(getMerchantForOwner).not.toHaveBeenCalled();
    expect(deleteMerchant).not.toHaveBeenCalled();
    expect(markPayoutsPaid).not.toHaveBeenCalled();
  });

  it("answers not found for a refused Owner when the gate sends nowhere, on actions and pages alike", async () => {
    install({ owners: { canUse: async () => false } });
    for (const write of Object.values(writes)) expect(await outcome(write)).toBe("notFound");
    const { listMerchantsForOwner } = await import("@/lib/merchant");
    const { default: Home } = await import("@/app/dashboard/page");
    expect(await outcome(Home)).toBe("notFound");
    expect(listMerchantsForOwner).not.toHaveBeenCalled();
    expect(createMerchant).not.toHaveBeenCalled();
    expect(markPayoutsPaid).not.toHaveBeenCalled();
  });

  it("leaves signing out, the account page and its actions open to a refused Owner", async () => {
    const signOut = vi.fn();
    const changeOwnerEmail = vi.fn(async () => null);
    const changeOwnerPassword = vi.fn(async () => null);
    vi.doMock("@/lib/auth", () => ({ auth: async () => session, signOut }));
    vi.doMock("@/lib/owner", () => ({ changeOwnerEmail, changeOwnerPassword, getOwnerEmail: async () => null }));
    vi.doMock("@/app/dashboard/account/AccountForms", () => ({ EmailForm: () => null, PasswordForm: () => null }));
    install({ owners: { canUse: async () => false } });

    const { default: Account } = await import("@/app/dashboard/account/page");
    expect(renderToStaticMarkup((await Account()) as ReactElement)).toContain("Account");

    const { changeEmailAction, changePasswordAction } = await import("@/app/dashboard/account/accountActions");
    const done = { error: "", done: true };
    expect(await changeEmailAction(done, form({ password: "pw", email: "new@example.com" }))).toEqual(done);
    expect(await changePasswordAction(done, form({ current: "pw", next: "a new password" }))).toEqual(done);
    expect(changeOwnerEmail).toHaveBeenCalledWith("owner-1", "pw", "new@example.com");
    expect(changeOwnerPassword).toHaveBeenCalledWith("owner-1", "pw", "a new password");

    const { signOutAction } = await import("@/app/dashboard/signOutAction");
    await signOutAction();
    expect(signOut).toHaveBeenCalled();
  });

  it("is not asked about an affiliate session", async () => {
    vi.doMock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "a1", role: "affiliate" } }) }));
    const canUse = vi.fn(async () => true);
    install({ owners: { canUse } });
    expect(await outcome(writes.payout)).toBe("redirect:/login");
    expect(canUse).not.toHaveBeenCalled();
    expect(markPayoutsPaid).not.toHaveBeenCalled();
  });
});

describe("owners.canUse for AI assistants", () => {
  const principal = { keyId: "k1", ownerId: "owner-1", canWrite: true };

  beforeEach(() => {
    // Mocked by the blocks above; the endpoint imports the real ones.
    for (const name of ["@/lib/affiliate", "@/lib/analytics", "@/lib/commission", "@/lib/db", "@/lib/merchant", "@/lib/owner", "@/lib/program", "@/lib/tracking", "@/lib/oauth"]) {
      vi.doUnmock(name);
    }
    vi.doMock("@/lib/merchantDomain", () => ({ isMerchantDomain: async () => false }));
    vi.doMock("@/lib/apiKey", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@/lib/apiKey")>()),
      authenticateApiKey: async () => principal,
    }));
  });

  function mcpRequest() {
    return new Request("https://admin.example.com/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer spf_installed" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
  }

  it("is asked for the key's Owner on the MCP endpoint, which refuses a refused Owner", async () => {
    const canUse = vi.fn(async () => false);
    install({ owners: { canUse } });
    const { POST } = await import("@/app/api/mcp/route");
    expect((await POST(mcpRequest())).status).toBe(403);
    expect(canUse).toHaveBeenCalledWith("owner-1");
  });

  it("is asked before a signed in assistant gets a key", async () => {
    const canUse = vi.fn(async () => false);
    const exchangeCode = vi.fn(async (_form: unknown, ask: (ownerId: string) => Promise<boolean>) =>
      (await ask("owner-1")) ? { accessToken: "spf_x", scope: "read" } : { error: "access_denied", description: "no" }
    );
    vi.doMock("@/lib/oauth", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/oauth")>()), exchangeCode }));
    install({ owners: { canUse } });
    const { POST } = await import("@/app/api/oauth/token/route");
    const res = await POST(new Request("https://admin.example.com/api/oauth/token", { method: "POST", body: "grant_type=authorization_code" }));
    expect(res.status).toBe(400);
    expect(canUse).toHaveBeenCalledWith("owner-1");
  });
});

describe("errors.register and errors.onRequestError", () => {
  beforeEach(() => {
    vi.doMock("@/lib/worker", () => ({ startWorker: () => {} }));
  });

  it("calls the installed startup hook in every runtime", async () => {
    const register = vi.fn();
    vi.doMock("@/extensions/installed-errors", () => ({ installedErrors: { register } }));
    vi.stubEnv("NEXT_RUNTIME", "edge");
    const instrumentation = await import("@/instrumentation");
    await instrumentation.register();
    vi.unstubAllEnvs();
    expect(register).toHaveBeenCalledOnce();
  });

  const context = { routerKind: "App Router", routePath: "/x", routeType: "render", renderSource: "react-server-components", revalidateReason: undefined } as const;

  it("passes every request error to the installed hook", async () => {
    const onRequestError = vi.fn();
    vi.doMock("@/extensions/installed-errors", () => ({ installedErrors: { onRequestError } }));
    const instrumentation = await import("@/instrumentation");
    const error = Object.assign(new Error("installed error"), { digest: "123" });
    await instrumentation.onRequestError(error, { path: "/x", method: "GET", headers: {} }, context);
    expect(onRequestError).toHaveBeenCalledWith(
      { name: "Error", message: "installed error", digest: "123", stack: error.stack },
      { path: "/x", method: "GET", headers: {} },
      context
    );
  });

  it("keeps cookies, tokens in the query string and attached data from the hook", async () => {
    const onRequestError = vi.fn();
    vi.doMock("@/extensions/installed-errors", () => ({ installedErrors: { onRequestError } }));
    const instrumentation = await import("@/instrumentation");
    const error = new Error("installed error", { cause: { headers: { cookie: "session=s" } } });
    const request = {
      path: "/affiliates/password?token=secret#top",
      method: "POST",
      headers: {
        "user-agent": "agent",
        "accept-language": "en",
        cookie: "session=s",
        authorization: "Bearer t",
        referer: "https://example.com/affiliates/password?token=secret",
        "x-forwarded-for": "203.0.113.1",
      },
    };
    await instrumentation.onRequestError(error, request, context);
    const [reportedError, reportedRequest] = onRequestError.mock.calls[0];
    expect(reportedError).not.toHaveProperty("cause");
    expect(reportedRequest).toEqual({
      path: "/affiliates/password",
      method: "POST",
      headers: { "user-agent": "agent", "accept-language": "en" },
    });
    expect(JSON.stringify(onRequestError.mock.calls)).not.toMatch(/secret|session=|Bearer|203\.0\.113/);
  });

  it("stops waiting for a hook that never finishes", async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const never = () => new Promise<void>(() => {});
    vi.doMock("@/extensions/installed-errors", () => ({ installedErrors: { register: never, onRequestError: never } }));
    vi.stubEnv("NEXT_RUNTIME", "edge");
    const instrumentation = await import("@/instrumentation");
    const registered = instrumentation.register();
    const reported = instrumentation.onRequestError(new Error("installed error"), { path: "/x", method: "GET", headers: {} }, context);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(Promise.all([registered, reported])).resolves.toBeDefined();
    expect(error).toHaveBeenCalledTimes(2);
    vi.unstubAllEnvs();
    error.mockRestore();
    vi.useRealTimers();
  });
});

describe("client.start", () => {
  it("is called when the browser entry loads", async () => {
    const start = vi.fn();
    vi.doMock("@/extensions/installed-client", () => ({ installedClient: { start } }));
    await import("@/instrumentation-client");
    expect(start).toHaveBeenCalledOnce();
  });

  it("does not stop the browser entry when it throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.doMock("@/extensions/installed-client", () => ({
      installedClient: {
        start: () => {
          throw new Error("installed failure");
        },
      },
    }));
    await expect(import("@/instrumentation-client")).resolves.toBeDefined();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("mail.platformServer", () => {
  const PLATFORM = { host: "mail.example.com", port: 587, user: "u", password: "p", from: "noreply@example.com" };
  // A product with no mail server of its own.
  const row = {
    smtpHost: null,
    smtpPort: null,
    smtpUser: null,
    smtpPasswordEnc: null,
    mailFrom: null,
    notifyNewAffiliates: true,
    notifyNewSales: true,
    emailAffiliates: true,
    ownerId: "owner-1",
    owner: { email: "o@example.com" },
  };

  beforeEach(() => {
    vi.doMock("@/lib/requestHost", () => ({ requestHost: async () => "affiliates.acme.com" }));
    vi.doMock("@/app/affiliates/merchantOnHost", () => ({ merchantOnHost: async () => ({ id: "m1", name: "Acme" }) }));
    vi.doMock("@/lib/db", () => ({ db: { merchant: { findUnique: async () => row } } }));
  });

  async function forgotPassword(): Promise<string> {
    const { default: ForgotPasswordPage } = await import("@/app/affiliates/forgot-password/page");
    return outcome(ForgotPasswordPage);
  }

  it("leaves a product without its own server with email off by default", async () => {
    expect(await forgotPassword()).toBe("redirect:/affiliates/login");
    const { smtpSettings } = await import("@/lib/mail");
    expect(await smtpSettings("m1")).toBeNull();
  });

  it("sends a product without its own server through it when set", async () => {
    install({}, { mail: { platformServer: PLATFORM } });
    expect(await forgotPassword()).toBe("rendered");
    const { smtpSettings } = await import("@/lib/mail");
    expect(await smtpSettings("m1")).toMatchObject({ host: "mail.example.com", from: "noreply@example.com", platform: { replyTo: "o@example.com" } });
  });
});

describe("mail.platformServer in the product's email settings", () => {
  const product = { id: "m1", slug: "acme" };
  const common = { notifyNewAffiliates: true, notifyNewSales: true, emailAffiliates: true, failure: null };
  const platform = { via: "platform" as const, product: "Acme", from: "affiliates@notify.example.com", replyTo: "o@example.com", dailyLimit: 500, waiting: false, ...common };
  const own = { via: "own" as const, host: "smtp.resend.com", port: 465, user: "resend", from: "hi@acme.com", ...common };

  async function render(status: Parameters<typeof import("@/app/dashboard/products/[product]/settings/MailSettings").MailSettings>[0]["status"]) {
    const { MailSettings } = await import("@/app/dashboard/products/[product]/settings/MailSettings");
    return renderToStaticMarkup(<MailSettings product={product} status={status} />);
  }

  it("shows the connect form with email off", async () => {
    const html = await render(null);
    expect(html).toContain("Connect");
    expect(html).not.toContain("sender name");
  });

  it("shows the product's own server, turned off for good when nothing else sends", async () => {
    const html = await render({ ...own, fallback: null });
    expect(html).toContain("hi@acme.com");
    expect(html).toContain("Turn off");
    expect(html).not.toContain("Remove");
  });

  it("removes the product's own server instead when the platform's would send", async () => {
    const html = await render({ ...own, fallback: "affiliates@notify.example.com" });
    expect(html).toContain("Remove");
    expect(html).not.toContain("Turn off");
  });

  it("shows email on through the platform's server, the product's own one click away", async () => {
    const html = await render(platform);
    expect(html).toContain("Sent from affiliates@notify.example.com with Acme as the sender name. Replies go to o@example.com.");
    expect(html).toContain('id="email"');
    expect(html).toContain("Send test");
    expect(html).toContain("Use your own mail server");
    expect(html).not.toContain("Provider");
    expect(html).toContain("Email me when someone joins");
    expect(html).not.toContain("emails a day");
  });

  it("says when emails wait for the daily limit", async () => {
    const html = await render({ ...platform, waiting: true });
    expect(html).toContain("Your products reached the limit of 500 emails a day. The rest go out automatically within 24 hours.");
    expect(html).toContain("use your own mail server");
  });
});
