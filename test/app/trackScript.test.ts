// Destructive: clears Merchant and Owner before every test. Point
// DATABASE_URL at a disposable database, never a real deployment's data.
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { NextRequest } from "next/server";
import vm from "node:vm";

import { db } from "@/lib/db";
import { GET } from "@/app/track.js/route";
import { DISCOUNT_COOKIE, REFERRAL_CLIENT_REFERENCE_PREFIX, REFERRAL_COOKIE } from "@/lib/referral";

let hasDatabase = false;
if (process.env.DATABASE_URL) {
  try {
    await db.$connect();
    hasDatabase = true;
  } catch {
    hasDatabase = false;
  }
}

const DOMAIN = "affiliates.acme.test";

async function clear() {
  await db.merchant.deleteMany();
  await db.owner.deleteMany();
}

async function seedMerchant(domain = DOMAIN, paymentProvider: "STRIPE" | "POLAR" = "STRIPE") {
  const owner = await db.owner.create({
    data: { email: `track-script-${crypto.randomUUID()}@example.com`, passwordHash: "x" },
  });
  return db.merchant.create({
    data: {
      slug: crypto.randomUUID(),
      ownerId: owner.id,
      name: "Acme",
      domain,
      websiteUrl: "https://acme.test",
      paymentProvider,
    },
  });
}

function serve(host: string, headers: Record<string, string> = {}) {
  return GET(new NextRequest("http://c0ffee1234ab:3000/track.js", { headers: { host, ...headers } }));
}

async function script(paymentProvider: "STRIPE" | "POLAR" = "STRIPE"): Promise<string> {
  await seedMerchant(DOMAIN, paymentProvider);
  return (await serve(DOMAIN)).text();
}

// The repo has no DOM library, so the served script runs against a tiny
// stand-in that implements only what it touches.
class FakeEl {
  nodeType = 1;
  parentNode: FakeEl | null = null;
  children: FakeEl[] = [];
  attrs = new Map<string, string>();
  shadowRoot: object | null = null;
  textContent = "";
  shadow: FakeEl | null = null;
  listeners: Array<{ type: string; fn: () => void }> = [];
  constructor(public tagName: string, attrs: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  get href() {
    return new URL(this.attrs.get("href") ?? "", "https://acme.test/").href;
  }
  set href(v: string) {
    this.attrs.set("href", v);
  }
  hasAttribute(k: string) {
    return this.attrs.has(k);
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  get attached(): boolean {
    return this.parentNode ? this.parentNode.attached : this === root();
  }
  appendChild(child: FakeEl) {
    child.parentNode = this;
    this.children.push(child);
    if (this.attached) notify(child);
    return child;
  }
  removeChild(child: FakeEl) {
    this.children = this.children.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }
  attachShadow() {
    this.shadow = new FakeEl("#shadow-root");
    return this.shadow;
  }
  addEventListener(type: string, fn: () => void) {
    this.listeners.push({ type, fn });
  }
  // Everything a reader sees, shadow root included.
  get text(): string {
    if (this.tagName === "#text") return this.textContent;
    if (this.tagName === "style") return "";
    return this.textContent + [...(this.shadow ? [this.shadow] : []), ...this.children].map((c) => c.text).join("");
  }
  // Supports the selector forms the script uses: a tag name, or a tag with a
  // [attr*="value"] filter, comma separated. Anything else throws, so a typo
  // in the script's selector fails a test rather than matching by accident.
  querySelectorAll(selector: string): FakeEl[] {
    const matchers = selector.split(",").map((part) => {
      const m = part.trim().match(/^([a-z-]+)(?:\[([a-z-]+)\*="([^"]*)"\])?$/);
      if (!m) throw new Error(`unsupported selector: ${part}`);
      const [, tag, attr, value] = m;
      return (el: FakeEl) =>
        el.tagName.toLowerCase() === tag && (!attr || (el.attrs.get(attr) ?? "").includes(value));
    });
    const out: FakeEl[] = [];
    const walk = (el: FakeEl) => {
      for (const c of el.children) {
        if (matchers.some((match) => match(c))) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

let rootEl: FakeEl;
let observers: Array<(records: Array<{ addedNodes: FakeEl[] }>) => void> = [];
const root = () => rootEl;
function notify(node: FakeEl) {
  for (const cb of observers) cb([{ addedNodes: [node] }]);
}

// Runs the script as a browser would, on a page whose body is built by `build`
// before the script runs. Returns the body and a way to click an element.
async function runOn(
  code: string,
  opts: {
    search?: string;
    cookie?: string;
    blockCookieWrites?: boolean;
    build?: (body: FakeEl) => void;
    /** What /api/track answers. */
    answer?: object;
    /** What /api/track/discount answers; unreachable when left out. A function answers each call in turn. */
    check?: object | (() => { status: number; body?: object });
    /** /api/track's status when it does not answer with a click. */
    trackStatus?: number;
    /** Makes document.createElement throw, as a page wrapping it badly might. */
    breakCreateElement?: boolean;
    storage?: Map<string, string>;
  } = {},
) {
  observers = [];
  const timers: { fn: () => void; ms: number }[] = [];
  rootEl = new FakeEl("html");
  const body = rootEl.appendChild(new FakeEl("body"));
  opts.build?.(body);
  const listeners: Array<{ type: string; fn: (e: { target: FakeEl }) => void }> = [];
  // A blocked write (a consent tool wrapping document.cookie) is dropped by the
  // setter; the test's own changes go through `jar` directly. A write sets
  // one cookie, as a browser's does, and max-age=0 removes it.
  const jar = new Map<string, string>();
  const load = (raw: string) => {
    jar.clear();
    for (const part of raw.split("; ").filter(Boolean)) {
      const at = part.indexOf("=");
      jar.set(part.slice(0, at), part.slice(at + 1));
    }
  };
  load(opts.cookie ?? "");
  const document = {
    documentElement: rootEl,
    body,
    get cookie() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(v: string) {
      if (opts.blockCookieWrites) return;
      const [pair, ...rest] = v.split("; ");
      const at = pair.indexOf("=");
      if (rest.includes("max-age=0")) jar.delete(pair.slice(0, at));
      else jar.set(pair.slice(0, at), pair.slice(at + 1));
    },
    addEventListener: (type: string, fn: (e: { target: FakeEl }) => void) => listeners.push({ type, fn }),
    createElement: (tag: string) => {
      if (opts.breakCreateElement) throw new Error("wrapped");
      return new FakeEl(tag);
    },
    createTextNode: (text: string) => Object.assign(new FakeEl("#text"), { nodeType: 3, textContent: text }),
  };
  const storage = opts.storage ?? new Map<string, string>();
  const asked: string[] = [];
  const sandbox: Record<string, unknown> = {
    document,
    URL,
    URLSearchParams,
    setTimeout: (fn: () => void, ms: number) => timers.push({ fn, ms }),
    MutationObserver: class {
      constructor(cb: (records: Array<{ addedNodes: FakeEl[] }>) => void) {
        observers.push(cb);
      }
      observe() {}
    },
    fetch: async (url: string) => {
      asked.push(url);
      if (!url.includes("/api/track/discount")) {
        if (opts.trackStatus) return { ok: false, status: opts.trackStatus, json: async () => null };
        return { ok: true, status: 200, json: async () => opts.answer ?? { referralToken: "fresh_token" } };
      }
      if (!opts.check) throw new Error("offline");
      if (typeof opts.check === "function") {
        const reply = opts.check();
        return { ok: reply.status === 200, status: reply.status, json: async () => reply.body };
      }
      return { ok: true, status: 200, json: async () => opts.check };
    },
  };
  const window: Record<string, unknown> = {
    ...sandbox,
    location: { search: opts.search ?? "", protocol: "https:" },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    },
  };
  sandbox.window = window;
  vm.runInNewContext(code, sandbox);
  await new Promise((r) => setTimeout(r, 0));
  const fire = (type: string, target: FakeEl) =>
    listeners.filter((l) => l.type === type).forEach((l) => l.fn({ target }));
  return {
    body,
    window,
    asked,
    cookies: () => new Map(jar),
    click: (target: FakeEl) => fire("click", target),
    // The visitor comes back to this page after following another affiliate
    // link elsewhere, which replaced the cookie.
    returnWith: (cookie: string) => {
      load(cookie);
      fire("visibilitychange", rootEl);
    },
    /** Runs what the script set a timer for, as if that time had passed. */
    tick: async () => {
      for (const timer of timers.splice(0)) timer.fn();
      await new Promise((r) => setTimeout(r, 0));
    },
    timers,
    // The cookie changes between page load and a click, with no event between.
    setCookie: (cookie: string) => {
      load(cookie);
    },
  };
}

const HELD = `${REFERRAL_COOKIE}=held_token`;
const REF = REFERRAL_CLIENT_REFERENCE_PREFIX;
const stripeLink = (href = "https://buy.stripe.com/test_abc") => new FakeEl("a", { href });

describe.skipIf(!hasDatabase)("track.js", () => {
  beforeEach(clear);
  afterAll(clear);

  it("writes the cookie under the namespaced name", async () => {
    // The Merchant's own auth provider shares this cookie jar, so the name has
    // to be one nothing else picks by accident.
    expect(await script()).toContain(`"${REFERRAL_COOKIE}="`);
  });

  it("sends back the token this browser already holds, so a reload keeps its click", async () => {
    const code = await script();
    expect(code).toContain('"&token=" + encodeURIComponent(token)');
  });

  it("never sends SameSite=None, which would make the cookie cross-site", async () => {
    const code = await script();
    expect(code).toContain("SameSite=Lax");
    expect(code).not.toContain("SameSite=None");
  });

  it("adds Secure at runtime rather than baking it in", async () => {
    // A Secure cookie on a plain-HTTP dev site is dropped with no error, and
    // tracking would fail in a way nobody can see. The script decides on the
    // page it actually runs on, not on the scheme this route was served over.
    const code = await script();
    expect(code).toContain('window.location.protocol === "https:" ? "; Secure" : ""');
  });

  it("bakes in the Merchant's stored domain, not the address this process answers on", async () => {
    // Behind the bundled proxy the server sees its own container address.
    // Baking that in points every Merchant's site at a hostname that only
    // resolves inside the Docker network, and nothing is ever tracked.
    const code = await script();
    expect(code).toContain('"https://affiliates.acme.test/api/track?via="');
    expect(code).not.toContain("c0ffee1234ab");
  });

  it("ignores X-Forwarded-Proto, which a request can set to anything", async () => {
    await seedMerchant();
    const code = await (await serve(DOMAIN, { "x-forwarded-proto": 'x";alert(1);//' })).text();
    expect(code).not.toContain("alert");
    expect(code).toContain('"https://affiliates.acme.test/api/track?via="');
  });

  it("uses http for a local development domain", async () => {
    await seedMerchant("localhost:3600");
    const code = await (await serve("localhost:3600")).text();
    expect(code).toContain('"http://localhost:3600/api/track?via="');
  });

  it("serves nothing for a host that is not a Merchant", async () => {
    await seedMerchant();
    const res = await serve('evil.test";alert(1);//');
    expect(res.status).toBe(404);
  });

  it("can be cached, but never across Merchants", async () => {
    await seedMerchant();
    const res = await serve(DOMAIN);
    expect(res.headers.get("cache-control")).toContain("max-age=");
    expect(res.headers.get("vary")).toBe("Host");
  });

  it("tags a Payment Link with the referral", async () => {
    const link = stripeLink();
    await runOn(await script(), { cookie: HELD, build: (b) => b.appendChild(link) });
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}held_token`);
  });

  it("keeps a client_reference_id the Merchant already set", async () => {
    const link = stripeLink("https://buy.stripe.com/test_abc?client_reference_id=user_42");
    await runOn(await script(), { cookie: HELD, build: (b) => b.appendChild(link) });
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe("user_42");
  });

  it("leaves links to anywhere else alone", async () => {
    const other = new FakeEl("a", { href: "https://example.com/pay" });
    const lookalike = new FakeEl("a", { href: "https://example.com/?u=buy.stripe.com" });
    await runOn(await script(), {
      cookie: HELD,
      build: (b) => {
        b.appendChild(other);
        b.appendChild(lookalike);
      },
    });
    expect(other.getAttribute("href")).toBe("https://example.com/pay");
    expect(lookalike.getAttribute("href")).toBe("https://example.com/?u=buy.stripe.com");
  });

  it("tags the buy button and the pricing table, and keeps one the Merchant set", async () => {
    const button = new FakeEl("stripe-buy-button");
    const table = new FakeEl("stripe-pricing-table");
    const own = new FakeEl("stripe-buy-button", { "client-reference-id": "user_42" });
    await runOn(await script(), {
      cookie: HELD,
      build: (b) => [button, table, own].forEach((el) => b.appendChild(el)),
    });
    expect(button.getAttribute("client-reference-id")).toBe(`${REF}held_token`);
    expect(table.getAttribute("client-reference-id")).toBe(`${REF}held_token`);
    expect(own.getAttribute("client-reference-id")).toBe("user_42");
  });

  it("sets the attribute on an embed that had already rendered, without replacing it", async () => {
    const rendered = new FakeEl("stripe-buy-button");
    rendered.shadowRoot = {};
    const { body } = await runOn(await script(), { cookie: HELD, build: (b) => b.appendChild(rendered) });
    expect(body.children[0]).toBe(rendered);
    expect(rendered.getAttribute("client-reference-id")).toBe(`${REF}held_token`);
  });

  it("looks up exactly the anchors and the two Stripe components", async () => {
    // The fake DOM only understands this selector, so a typo in the script's
    // selector fails the other tests; this pins what it is meant to match.
    const code = await script();
    expect(code).toContain(JSON.stringify('a[href*="buy.stripe.com"], stripe-buy-button, stripe-pricing-table'));
  });

  describe("on a Polar product", () => {
    const polarLink = (href: string) => new FakeEl("a", { href });

    it("tags a checkout link with the referral in reference_id", async () => {
      const link = polarLink("https://buy.polar.sh/polar_cl_abc");
      await runOn(await script("POLAR"), { cookie: HELD, build: (b) => b.appendChild(link) });
      expect(new URL(link.href).searchParams.get("reference_id")).toBe(`${REF}held_token`);
    });

    it("tags a checkout link served from Polar's API host", async () => {
      const link = polarLink("https://api.polar.sh/v1/checkout-links/polar_cl_abc/redirect");
      await runOn(await script("POLAR"), { cookie: HELD, build: (b) => b.appendChild(link) });
      expect(new URL(link.href).searchParams.get("reference_id")).toBe(`${REF}held_token`);
    });

    it("tags a sandbox checkout link", async () => {
      const link = polarLink("https://sandbox-api.polar.sh/v1/checkout-links/polar_cl_abc/redirect");
      await runOn(await script("POLAR"), { cookie: HELD, build: (b) => b.appendChild(link) });
      expect(new URL(link.href).searchParams.get("reference_id")).toBe(`${REF}held_token`);
    });

    it("keeps a reference_id the Merchant already set, and leaves Stripe links alone", async () => {
      const own = polarLink("https://buy.polar.sh/polar_cl_abc?reference_id=user_42");
      const stripe = stripeLink();
      await runOn(await script("POLAR"), {
        cookie: HELD,
        build: (b) => {
          b.appendChild(own);
          b.appendChild(stripe);
        },
      });
      expect(new URL(own.href).searchParams.get("reference_id")).toBe("user_42");
      expect(stripe.getAttribute("href")).toBe("https://buy.stripe.com/test_abc");
    });
  });

  it("tags elements added after the script ran", async () => {
    const { body } = await runOn(await script(), { cookie: HELD });
    const link = stripeLink();
    const button = new FakeEl("stripe-buy-button");
    const wrapper = new FakeEl("div");
    wrapper.appendChild(button);
    body.appendChild(link);
    body.appendChild(wrapper);
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}held_token`);
    expect(button.getAttribute("client-reference-id")).toBe(`${REF}held_token`);
  });

  it("tags a link whose href changed after load when it is clicked", async () => {
    const link = stripeLink();
    const { click } = await runOn(await script(), { cookie: HELD, build: (b) => b.appendChild(link) });
    link.href = "https://buy.stripe.com/test_other";
    click(link);
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}held_token`);
  });

  it("tags on a page without ?via= from the held cookie", async () => {
    const link = stripeLink();
    await runOn(await script(), { cookie: `a=1; ${HELD}`, build: (b) => b.appendChild(link) });
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}held_token`);
  });

  it("uses the fresh token from ?via= rather than the held one", async () => {
    const link = stripeLink();
    await runOn(await script(), { search: "?via=sarah", cookie: HELD, build: (b) => b.appendChild(link) });
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}fresh_token`);
  });

  it("reads the parameter of the tool a product moved from, and only for that product", async () => {
    const plain = stripeLink();
    await runOn(await script(), { search: "?ref=sarah", build: (b) => b.appendChild(plain) });
    expect(plain.href).toBe("https://buy.stripe.com/test_abc");

    await db.merchant.updateMany({ data: { legacyReferralParam: "ref" } });
    const moved = stripeLink();
    await runOn(await (await serve(DOMAIN)).text(), { search: "?ref=sarah", build: (b) => b.appendChild(moved) });
    expect(new URL(moved.href).searchParams.get("client_reference_id")).toBe(`${REF}fresh_token`);
  });

  it("tags nothing when no token is known", async () => {
    const link = stripeLink();
    const button = new FakeEl("stripe-buy-button");
    const { body } = await runOn(await script(), {
      build: (b) => [link, button].forEach((el) => b.appendChild(el)),
    });
    const late = stripeLink();
    body.appendChild(late);
    expect(link.getAttribute("href")).toBe("https://buy.stripe.com/test_abc");
    expect(late.getAttribute("href")).toBe("https://buy.stripe.com/test_abc");
    expect(button.hasAttribute("client-reference-id")).toBe(false);
  });

  it("replaces an older affiliate's token in a link, including at click time", async () => {
    const link = stripeLink(`https://buy.stripe.com/test_abc?client_reference_id=${REF}old_token`);
    const { click, setCookie } = await runOn(await script(), { cookie: HELD, build: (b) => b.appendChild(link) });
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}held_token`);
    setCookie(`${REFERRAL_COOKIE}=newer_token`);
    click(link);
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}newer_token`);
  });

  it("keeps every other query parameter when it swaps the token", async () => {
    const link = stripeLink(`https://buy.stripe.com/test_abc?prefilled_email=a%40b.co&client_reference_id=${REF}old_token`);
    await runOn(await script(), { cookie: HELD, build: (b) => b.appendChild(link) });
    const params = new URL(link.href).searchParams;
    expect(params.get("prefilled_email")).toBe("a@b.co");
    expect(params.get("client_reference_id")).toBe(`${REF}held_token`);
  });

  it("replaces an older affiliate's token on the embeds", async () => {
    const button = new FakeEl("stripe-buy-button", { "client-reference-id": `${REF}old_token` });
    const table = new FakeEl("stripe-pricing-table", { "client-reference-id": `${REF}old_token` });
    await runOn(await script(), { cookie: HELD, build: (b) => [button, table].forEach((el) => b.appendChild(el)) });
    expect(button.getAttribute("client-reference-id")).toBe(`${REF}held_token`);
    expect(table.getAttribute("client-reference-id")).toBe(`${REF}held_token`);
  });

  it("moves a page left open to the newer affiliate when the visitor comes back", async () => {
    const link = stripeLink();
    const button = new FakeEl("stripe-buy-button");
    const { returnWith } = await runOn(await script(), {
      cookie: HELD,
      build: (b) => [link, button].forEach((el) => b.appendChild(el)),
    });
    returnWith(`${REFERRAL_COOKIE}=newer_token`);
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}newer_token`);
    expect(button.getAttribute("client-reference-id")).toBe(`${REF}newer_token`);
  });

  it("does not touch a Merchant's own value when the visitor comes back", async () => {
    const link = stripeLink("https://buy.stripe.com/test_abc?client_reference_id=user_42");
    const own = new FakeEl("stripe-pricing-table", { "client-reference-id": "user_42" });
    const { returnWith, click, setCookie } = await runOn(await script(), {
      cookie: HELD,
      build: (b) => [link, own].forEach((el) => b.appendChild(el)),
    });
    returnWith(`${REFERRAL_COOKIE}=newer_token`);
    setCookie(`${REFERRAL_COOKIE}=newest_token`);
    click(link);
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe("user_42");
    expect(own.getAttribute("client-reference-id")).toBe("user_42");
  });

  it("keeps the fresh ?via= token when the cookie still holds an older one", async () => {
    // The script's own cookie write is blocked here (the fake jar ignores it),
    // so the older cookie stays in place; a click must not revert to it.
    const link = stripeLink();
    const button = new FakeEl("stripe-buy-button");
    const { click, returnWith } = await runOn(await script(), {
      search: "?via=sarah",
      cookie: HELD,
      blockCookieWrites: true,
      build: (b) => [link, button].forEach((el) => b.appendChild(el)),
    });
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}fresh_token`);
    click(link);
    returnWith(HELD);
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}fresh_token`);
    expect(button.getAttribute("client-reference-id")).toBe(`${REF}fresh_token`);
  });

  it("still follows a genuinely newer cookie after a ?via= click", async () => {
    const link = stripeLink();
    const { click, setCookie } = await runOn(await script(), {
      search: "?via=sarah",
      cookie: HELD,
      blockCookieWrites: true,
      build: (b) => b.appendChild(link),
    });
    setCookie(`${REFERRAL_COOKIE}=newer_token`);
    click(link);
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}newer_token`);
  });

  it("writes nothing when the token is already current", async () => {
    const link = stripeLink(`https://buy.stripe.com/test_abc?client_reference_id=${REF}held_token`);
    const button = new FakeEl("stripe-buy-button", { "client-reference-id": `${REF}held_token` });
    let writes = 0;
    button.setAttribute = () => {
      writes++;
    };
    const before = link.getAttribute("href");
    const { click } = await runOn(await script(), {
      cookie: HELD,
      build: (b) => [link, button].forEach((el) => b.appendChild(el)),
    });
    click(link);
    expect(link.getAttribute("href")).toBe(before);
    expect(writes).toBe(0);
  });

  it("treats an empty client_reference_id as absent and tags the link", async () => {
    const link = stripeLink("https://buy.stripe.com/test_abc?client_reference_id=");
    await runOn(await script(), { cookie: HELD, build: (b) => b.appendChild(link) });
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}held_token`);
  });

  it("treats an empty client-reference-id on an embed as absent and tags it", async () => {
    const button = new FakeEl("stripe-buy-button", { "client-reference-id": "" });
    const table = new FakeEl("stripe-pricing-table", { "client-reference-id": "" });
    await runOn(await script(), { cookie: HELD, build: (b) => [button, table].forEach((el) => b.appendChild(el)) });
    expect(button.getAttribute("client-reference-id")).toBe(`${REF}held_token`);
    expect(table.getAttribute("client-reference-id")).toBe(`${REF}held_token`);
  });

  it("keeps a non-empty value that only resembles ours", async () => {
    const link = stripeLink("https://buy.stripe.com/test_abc?client_reference_id=xsupaffi_abc");
    const own = new FakeEl("stripe-buy-button", { "client-reference-id": "SUPAFFI_abc" });
    await runOn(await script(), { cookie: HELD, build: (b) => [link, own].forEach((el) => b.appendChild(el)) });
    expect(new URL(link.href).searchParams.get("client_reference_id")).toBe("xsupaffi_abc");
    expect(own.getAttribute("client-reference-id")).toBe("SUPAFFI_abc");
  });

  describe("with a discount applied through links", () => {
    const DISCOUNT = { code: "SARAH20", ref: "promo_123", label: "20% off for 3 months", name: "Sarah", banner: true, newCustomersOnly: false };
    const answer = (discount: object | null = DISCOUNT) => ({ referralToken: "fresh_token", ...(discount ? { discount } : {}) });
    const held = (token: string, discount: object = DISCOUNT) =>
      `${REFERRAL_COOKIE}=${token}; ${DISCOUNT_COOKIE}=${encodeURIComponent(JSON.stringify({ ...discount, token }))}`;
    const promo = (link: FakeEl, param = "prefilled_promo_code") => new URL(link.href).searchParams.get(param);
    const bar = (body: FakeEl) => body.children.find((c) => c.shadow) ?? null;

    it("fills in the affiliate's code on a Payment Link, next to the referral", async () => {
      const link = stripeLink();
      await runOn(await script(), { search: "?via=sarah", answer: answer(), build: (b) => b.appendChild(link) });
      expect(promo(link)).toBe("SARAH20");
      expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}fresh_token`);
    });

    it("fills in discount_code on a Polar checkout link", async () => {
      const link = new FakeEl("a", { href: "https://buy.polar.sh/polar_cl_abc" });
      await runOn(await script("POLAR"), { search: "?via=sarah", answer: answer(), build: (b) => b.appendChild(link) });
      expect(promo(link, "discount_code")).toBe("SARAH20");
      expect(promo(link)).toBeNull();
    });

    it("keeps the cookie with the token it came with, and shows the code to the Merchant's own checkout", async () => {
      const { cookies, window } = await runOn(await script(), { search: "?via=sarah", answer: answer() });
      expect(JSON.parse(decodeURIComponent(cookies().get(DISCOUNT_COOKIE)!))).toEqual({ ...DISCOUNT, token: "fresh_token" });
      expect((window.supaffi as { discount: unknown }).discount).toEqual({ code: "SARAH20", ref: "promo_123" });
    });

    it("keeps a promo code the Merchant put on the link", async () => {
      const link = stripeLink("https://buy.stripe.com/test_abc?prefilled_promo_code=LAUNCH");
      await runOn(await script(), { search: "?via=sarah", answer: answer(), build: (b) => b.appendChild(link) });
      expect(promo(link)).toBe("LAUNCH");
      // The referral still goes on: the sale is credited through it.
      expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}fresh_token`);
    });

    it("still fills in the code when the Merchant set their own reference", async () => {
      const link = stripeLink("https://buy.stripe.com/test_abc?client_reference_id=user_42");
      await runOn(await script(), { search: "?via=sarah", answer: answer(), build: (b) => b.appendChild(link) });
      expect(new URL(link.href).searchParams.get("client_reference_id")).toBe("user_42");
      expect(promo(link)).toBe("SARAH20");
    });

    it("fills in the held code on a later page with no ?via=", async () => {
      const link = stripeLink();
      await runOn(await script(), { cookie: held("held_token"), build: (b) => b.appendChild(link) });
      expect(promo(link)).toBe("SARAH20");
    });

    it("ignores a held code that came with another token", async () => {
      const link = stripeLink();
      const cookie = `${REFERRAL_COOKIE}=newer_token; ${held("older_token").split("; ")[1]}`;
      const { body, window } = await runOn(await script(), { cookie, build: (b) => b.appendChild(link) });
      expect(promo(link)).toBeNull();
      expect(bar(body)).toBeNull();
      expect((window.supaffi as { discount: unknown }).discount).toBeNull();
    });

    it("ignores a code cookie that is not one the script wrote", async () => {
      const code = await script();
      for (const forged of [
        { ...DISCOUNT, code: "sarah20" },
        { ...DISCOUNT, code: "X&prefilled_email=a" },
        { ...DISCOUNT, ref: "promo 1" },
        { ...DISCOUNT, name: "x".repeat(41) },
        { ...DISCOUNT, banner: "yes" },
        { ...DISCOUNT, label: "" },
      ]) {
        const link = stripeLink();
        const { body } = await runOn(code, { cookie: held("held_token", forged), build: (b) => b.appendChild(link) });
        expect(promo(link)).toBeNull();
        expect(bar(body)).toBeNull();
      }
      const link = stripeLink();
      await runOn(code, { cookie: `${REFERRAL_COOKIE}=held_token; ${DISCOUNT_COOKIE}=%7Bnot json`, build: (b) => b.appendChild(link) });
      expect(promo(link)).toBeNull();
    });

    it("drops the older code when a click carries none", async () => {
      const link = stripeLink();
      const { cookies } = await runOn(await script(), {
        search: "?via=bob",
        cookie: held("held_token"),
        answer: answer(null),
        build: (b) => b.appendChild(link),
      });
      expect(promo(link)).toBeNull();
      expect(cookies().has(DISCOUNT_COOKIE)).toBe(false);
    });

    it("moves the code to the newer affiliate's when the visitor comes back, and takes it off for one with none", async () => {
      const link = stripeLink();
      const own = stripeLink("https://buy.stripe.com/test_own?prefilled_promo_code=LAUNCH");
      const { returnWith, body, asked } = await runOn(await script(), {
        cookie: held("held_token"),
        build: (b) => [link, own].forEach((el) => b.appendChild(el)),
      });
      returnWith(held("newer_token", { ...DISCOUNT, code: "BOB10", name: "Bob" }));
      expect(promo(link)).toBe("BOB10");
      // The cookie came from another tab, or from anything on the site, so
      // the banner waits for the app as on a fresh page.
      expect(bar(body)).toBeNull();
      await new Promise((r) => setTimeout(r, 0));
      expect(asked).toContain("https://affiliates.acme.test/api/track/discount?token=newer_token");
      expect(bar(body)!.text).toContain("Bob\u2019s code BOB10");

      returnWith(`${REFERRAL_COOKIE}=newest_token`);
      expect(promo(link)).toBeNull();
      expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}newest_token`);
      expect(promo(own)).toBe("LAUNCH");
      expect(bar(body)).toBeNull();
    });

    it("writes nothing when the link already has the current referral and code", async () => {
      const link = stripeLink(`https://buy.stripe.com/test_abc?client_reference_id=${REF}held_token&prefilled_promo_code=SARAH20`);
      const before = link.getAttribute("href");
      const { click } = await runOn(await script(), { cookie: held("held_token"), build: (b) => b.appendChild(link) });
      click(link);
      expect(link.getAttribute("href")).toBe(before);
    });

    it("leaves the buy button and pricing table without a code, which they cannot take", async () => {
      const button = new FakeEl("stripe-buy-button");
      await runOn(await script(), { cookie: held("held_token"), build: (b) => b.appendChild(button) });
      expect([...button.attrs.keys()]).toEqual(["client-reference-id"]);
    });

    it("shows a banner with the affiliate's first name, the discount and the code", async () => {
      const { body } = await runOn(await script(), { search: "?via=sarah", answer: answer() });
      expect(bar(body)!.text).toBe("Sarah\u2019s code SARAH20 gives you 20% off for 3 months at checkout.\u00d7");
    });

    it("says it plainly when the affiliate has no name", async () => {
      const { body } = await runOn(await script(), { search: "?via=sarah", answer: answer({ ...DISCOUNT, name: null }) });
      expect(bar(body)!.text).toContain("Code SARAH20 gives you 20% off for 3 months at checkout.");
    });

    it("shows no banner when the program does not ask for one", async () => {
      const link = stripeLink();
      const { body } = await runOn(await script(), {
        search: "?via=sarah",
        answer: answer({ ...DISCOUNT, banner: false }),
        build: (b) => b.appendChild(link),
      });
      expect(bar(body)).toBeNull();
      expect(promo(link)).toBe("SARAH20");
    });

    it("drops a name that does not read as one, whatever wrote it", async () => {
      const code = await script();
      for (const name of ["<b>x</b>", "Visit evil.example now", "x".repeat(30)]) {
        const { body } = await runOn(code, { search: "?via=sarah", answer: answer({ ...DISCOUNT, name }) });
        const p = bar(body)!.shadow!.children.find((c) => c.attrs.get("class") === "bar")!.children[0];
        expect(p.children[0].tagName).toBe("#text");
        expect(p.children[0].textContent).toBe("Code ");
      }
      const { body } = await runOn(code, { search: "?via=sarah", answer: answer({ ...DISCOUNT, name: "Zoë" }) });
      expect(bar(body)!.text).toContain("Zoë\u2019s code SARAH20");
    });

    it("asks whether a held code still holds before showing its banner, and drops it if not", async () => {
      const link = stripeLink();
      const { body, asked, cookies } = await runOn(await script(), { cookie: held("held_token"), check: {}, build: (b) => b.appendChild(link) });
      expect(asked).toEqual(["https://affiliates.acme.test/api/track/discount?token=held_token"]);
      expect(promo(link)).toBeNull();
      expect(bar(body)).toBeNull();
      expect(cookies().has(DISCOUNT_COOKIE)).toBe(false);
      expect(cookies().get(REFERRAL_COOKIE)).toBe("held_token");
    });

    it("shows the code the app answers with, which may have changed", async () => {
      const link = stripeLink();
      const { body } = await runOn(await script(), {
        cookie: held("held_token"),
        check: { discount: { ...DISCOUNT, code: "SARAH30", label: "30% off forever" } },
        build: (b) => b.appendChild(link),
      });
      expect(promo(link)).toBe("SARAH30");
      expect(bar(body)!.text).toContain("Sarah\u2019s code SARAH30 gives you 30% off forever at checkout.");
    });

    it("says new customers when the code is for a first purchase only", async () => {
      const { body } = await runOn(await script(), { search: "?via=sarah", answer: answer({ ...DISCOUNT, newCustomersOnly: true }) });
      expect(bar(body)!.text).toContain("Sarah\u2019s code SARAH20 gives new customers 20% off for 3 months at checkout.");
    });

    it("tags the links at once while the affiliate's first code is made, then fills it in", async () => {
      const link = stripeLink();
      const replies = [{ status: 503 }, { status: 200, body: { discount: DISCOUNT } }];
      const { body, asked, tick } = await runOn(await script(), {
        search: "?via=sarah",
        answer: { referralToken: "fresh_token", discountPending: true },
        check: () => replies.shift()!,
        build: (b) => b.appendChild(link),
      });
      // The referral is on the link before any code exists.
      expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}fresh_token`);
      expect(promo(link)).toBeNull();
      expect(asked.filter((u) => u.includes("/api/track/discount"))).toEqual([]);

      await tick();
      // Not made yet: asked again a moment later.
      expect(promo(link)).toBeNull();
      await tick();
      expect(asked.filter((u) => u.includes("/api/track/discount"))).toHaveLength(2);
      expect(promo(link)).toBe("SARAH20");
      expect(bar(body)!.text).toContain("SARAH20");
    });

    it("checks a held code when a new click cannot be recorded", async () => {
      const link = stripeLink();
      const { body, asked } = await runOn(await script(), {
        search: "?via=someone",
        trackStatus: 429,
        cookie: held("held_token"),
        check: { discount: DISCOUNT },
        build: (b) => b.appendChild(link),
      });
      expect(asked).toContain("https://affiliates.acme.test/api/track/discount?token=held_token");
      expect(promo(link)).toBe("SARAH20");
      expect(bar(body)).not.toBeNull();
    });

    it("keeps the held code when the app cannot tell yet", async () => {
      const link = stripeLink();
      const { body } = await runOn(await script(), { cookie: held("held_token"), check: () => ({ status: 503 }), build: (b) => b.appendChild(link) });
      expect(promo(link)).toBe("SARAH20");
      expect(bar(body)).not.toBeNull();
    });

    it("keeps the held code when the app cannot be reached", async () => {
      const link = stripeLink();
      const { body } = await runOn(await script(), { cookie: held("held_token"), build: (b) => b.appendChild(link) });
      expect(promo(link)).toBe("SARAH20");
      expect(bar(body)).not.toBeNull();
    });

    it("asks nothing of a visitor who holds no discount", async () => {
      const { asked } = await runOn(await script(), { cookie: HELD });
      expect(asked).toEqual([]);
    });

    it("still tags the links when the banner cannot be drawn", async () => {
      const link = stripeLink();
      await runOn(await script(), { search: "?via=sarah", answer: answer(), breakCreateElement: true, build: (b) => b.appendChild(link) });
      expect(promo(link)).toBe("SARAH20");
      expect(new URL(link.href).searchParams.get("client_reference_id")).toBe(`${REF}fresh_token`);
    });

    it("stays closed for that code once the visitor closes it", async () => {
      const storage = new Map<string, string>();
      const code = await script();
      const { body } = await runOn(code, { search: "?via=sarah", answer: answer(), storage });
      const close = bar(body)!.shadow!.children[1].children[1];
      expect(close.getAttribute("aria-label")).toBe("Dismiss discount");
      close.listeners.find((l) => l.type === "click")!.fn();
      expect(bar(body)).toBeNull();

      const again = await runOn(code, { cookie: held("held_token"), storage });
      expect(bar(again.body)).toBeNull();
      const other = await runOn(code, { cookie: held("held_token", { ...DISCOUNT, code: "BOB10" }), storage });
      expect(bar(other.body)).not.toBeNull();
    });
  });
});
