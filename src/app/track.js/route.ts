import { NextRequest, NextResponse } from "next/server";
import type { PaymentProvider } from "@prisma/client";
import { db } from "@/lib/db";
import { ext } from "@/extensions";
import { servedDomain } from "@/lib/domainOwnership";
import { DISCOUNT_COOKIE, REFERRAL_CLIENT_REFERENCE_PREFIX, REFERRAL_COOKIE, REFERRAL_QUERY_PARAM } from "@/lib/referral";
import { originFor } from "@/lib/url";

// The hosted checkout links each provider builds without the Merchant's code,
// the query parameter that carries a reference through to the sale, and the
// one that fills in a promo code.
// Stripe's Payment Links take client_reference_id. Polar's checkout links take
// reference_id, which Polar copies into the checkout's metadata
// (polar.sh/docs/features/checkout/links). Polar also serves them from its API
// hosts, as /v1/checkout-links/<id>/redirect, which is the sandbox's only form.
//
// Payment Links take prefilled_promo_code, which "has no effect" unless the
// link allows promotion codes, and an invalid one "is ignored"
// (docs.stripe.com/payment-links/customize). Buy buttons and pricing tables
// have no attribute for one (payment-links/buy-button), so their customers
// type the code the banner shows. Polar's checkout links take discount_code,
// "Prefill the discount code field" (polar.sh/docs/features/checkout/links).
const CHECKOUT_LINKS: Record<PaymentProvider, { hosts: string[]; param: string; promoParam: string; selector: string }> = {
  STRIPE: {
    hosts: ["buy.stripe.com"],
    param: "client_reference_id",
    promoParam: "prefilled_promo_code",
    selector: 'a[href*="buy.stripe.com"], stripe-buy-button, stripe-pricing-table',
  },
  POLAR: {
    hosts: ["buy.polar.sh", "api.polar.sh", "sandbox-api.polar.sh"],
    param: "reference_id",
    promoParam: "discount_code",
    selector: 'a[href*="buy.polar.sh"], a[href*="polar.sh/v1/checkout-links/"]',
  },
};

// The banner's look. System fonts and plain colours, so it sits on any site
// without loading anything. It clears a phone's home indicator, its close
// button is big enough for a thumb, and it slides in unless the visitor asked
// for reduced motion.
const BANNER_CSS = [
  ".bar{position:relative;display:flex;align-items:center;justify-content:center;margin:0;padding:12px 60px calc(12px + env(safe-area-inset-bottom,0px));background:#111;color:#fff;font:14px/1.4 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;text-align:center;box-shadow:0 -1px 0 rgba(255,255,255,.08);animation:supaffi-in .2s ease-out}",
  "@keyframes supaffi-in{from{transform:translateY(100%)}}",
  "@media (prefers-reduced-motion:reduce){.bar{animation:none}}",
  "p{margin:0}",
  "strong{font-weight:600;letter-spacing:.06em}",
  "button{position:absolute;top:50%;right:10px;width:40px;height:40px;margin-top:-20px;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;font-family:inherit;font-size:20px;line-height:1;cursor:pointer;opacity:.7}",
  "button:hover{opacity:1;background:rgba(255,255,255,.12)}",
  "button:focus-visible{opacity:1;outline:2px solid #fff;outline-offset:1px}",
].join("");

// Served at /track.js on the Merchant's own Supaffi domain, embedded on
// the Merchant's actual site with a plain <script src="..."> tag — a
// third-party script like Google Analytics or Meta Pixel (see CONTEXT.md:
// cookie consent is the Merchant's responsibility, same as any other
// third-party script, not something Supaffi builds a consent API for).
//
// Baking the origin in at serve time, rather than relying on
// document.currentScript, since that only works reliably for a plain,
// synchronously-loaded <script> tag and breaks if the Merchant loads it
// any other way (async, dynamically injected, through a tag manager).
export async function GET(req: NextRequest) {
  // The Host header only selects a Merchant; the origin written into the
  // script comes from that Merchant's stored domain. Pasting request headers
  // into JavaScript let anyone who could influence them (or a cache keyed
  // without them) serve script that runs on a Merchant's site. X-Forwarded-Proto
  // is ignored for the same reason: originFor already knows the scheme.
  const host = req.headers.get("host");
  const merchant = host
    ? await db.merchant.findFirst({
        where: servedDomain(host),
        select: { domain: true, paymentProvider: true, ownerId: true, legacyReferralParam: true },
      })
    : null;
  if (!merchant?.domain) {
    return new NextResponse(null, { status: 404 });
  }
  // A product owners.serves turns away gets a script that does nothing, so
  // the Merchant's site shows no error, cached briefly so it comes back soon
  // after the product is served again.
  if (!(await ext.owners.serves(merchant.ownerId))) {
    return new NextResponse("", {
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        Vary: "Host",
      },
    });
  }

  const trackUrl = JSON.stringify(`${originFor(merchant.domain)}/api/track?${REFERRAL_QUERY_PARAM}=`);
  const discountUrl = JSON.stringify(`${originFor(merchant.domain)}/api/track/discount?token=`);
  const links = CHECKOUT_LINKS[merchant.paymentProvider];

  const script = `
(function () {
  var params = new URLSearchParams(window.location.search);
  var code = params.get(${JSON.stringify(REFERRAL_QUERY_PARAM)})${
    // Links shared before the product moved here carry the old tool's parameter.
    merchant.legacyReferralParam ? ` || params.get(${JSON.stringify(merchant.legacyReferralParam)})` : ""
  };

  // The token this browser already holds, read by exact cookie name. Sent
  // back to /api/track so a reload keeps its Click rather than starting a new
  // referral, and re-read later so a newer affiliate click is picked up.
  function readHeld() {
    var held = document.cookie.split("; ").filter(function (c) {
      return c.indexOf(${JSON.stringify(`${REFERRAL_COOKIE}=`)}) === 0;
    })[0];
    return held ? held.slice(${JSON.stringify(`${REFERRAL_COOKIE}=`)}.length) : "";
  }
  var token = readHeld();
  // The cookie value last seen or written by this script. A re-read only moves
  // the links when the cookie has changed since, so a fresh token whose cookie
  // write was blocked (or shadowed by a same-named cookie) is not undone by
  // reading back the older value.
  var seen = token;

  // Lifetime and flags shared by both cookies. A generous fixed client-side
  // lifetime, just so the browser doesn't drop the cookie too early. The
  // Attribution Window itself is enforced server-side against
  // Click.expiresAt when a purchase comes in, not by this cookie's own
  // duration.
  //
  // SameSite=Lax, never None: these cookies are only ever read first-party,
  // by the Merchant's own checkout code on their own domain. Secure is added
  // only over HTTPS, because a Secure cookie on a plain-HTTP dev site is
  // silently dropped and tracking would fail with no error.
  function attrs(maxAge) {
    return "; path=/; max-age=" + maxAge + "; SameSite=Lax" + (window.location.protocol === "https:" ? "; Secure" : "");
  }

  // The discount the affiliate's program applies through their link, as
  // /api/track gave it with the token. Kept with that token and read back only
  // for it, so a cookie left from an older affiliate's click can never put
  // their code on a newer one's checkout. Checked before use, because anything
  // on the page can write this cookie.
  var DISCOUNT = ${JSON.stringify(`${DISCOUNT_COOKIE}=`)};
  var LATER = {};
  function valid(d) {
    return !!d && typeof d.code === "string" && /^[A-Z0-9]{3,20}$/.test(d.code) &&
      typeof d.ref === "string" && /^[A-Za-z0-9_-]{1,255}$/.test(d.ref) &&
      typeof d.label === "string" && d.label.length > 0 && d.label.length <= 100 &&
      (d.name === null || (typeof d.name === "string" && d.name.length <= 40)) &&
      typeof d.banner === "boolean" && typeof d.newCustomersOnly === "boolean";
  }
  // The app only sends a name that reads as one. The same rule here, since
  // the cookie can be written by anything on the site; a name that fails it
  // is dropped and the banner greets no one. Built at run time: an old browser
  // without Unicode property escapes falls back to plain letters.
  function nameOk(name) {
    var rule;
    try { rule = new RegExp("^\\\\p{L}(?:[\\\\p{L}\\\\p{M}'\u2019-]{0,18}\\\\p{L})?$", "u"); } catch (e) { rule = /^[A-Za-z]{1,20}$/; }
    return typeof name === "string" && rule.test(name);
  }
  function discountFor(d, t) {
    return valid(d) ? { code: d.code, ref: d.ref, label: d.label, name: nameOk(d.name) ? d.name : null, banner: d.banner, newCustomersOnly: d.newCustomersOnly, token: t } : null;
  }
  function readDiscount(t) {
    if (!t) return null;
    var held = document.cookie.split("; ").filter(function (c) {
      return c.indexOf(DISCOUNT) === 0;
    })[0];
    if (!held) return null;
    var d;
    try { d = JSON.parse(decodeURIComponent(held.slice(DISCOUNT.length))); } catch (e) { return null; }
    return d && d.token === t ? discountFor(d, t) : null;
  }
  var discount = readDiscount(token);
  // A discount kept from an earlier page goes on the links at once (a stale
  // code at checkout is ignored, or the customer clears it), but the banner
  // waits until the app says it still holds.
  var confirmed = !discount;
  function remember(d) {
    document.cookie = DISCOUNT + (d ? encodeURIComponent(JSON.stringify(d)) + attrs(60 * 60 * 24 * 90) : attrs(0));
  }

  // What a checkout the Merchant builds in code passes on: the code's id at
  // the provider, and its text.
  function expose() {
    window.supaffi = window.supaffi || {};
    window.supaffi.discount = discount ? { code: discount.code, ref: discount.ref } : null;
  }

  // Checkouts the provider builds without the Merchant's code (Stripe's
  // Payment Links, buy buttons and pricing tables, Polar's checkout links)
  // have no place for metadata, so they carry the token in the link's
  // reference. An empty value counts as absent, and one carrying our prefix
  // is ours to keep current (last click wins). Any other value is the
  // Merchant's own and is never overwritten.
  var LINK_HOSTS = ${JSON.stringify(links.hosts)};
  var LINK_PARAM = ${JSON.stringify(links.param)};
  // A promo code already on a link is the Merchant's own and is kept, unless
  // this script put it there; then it follows the current discount.
  var PROMO_PARAM = ${JSON.stringify(links.promoParam)};
  var written = Object.create(null);
  function tag(el) {
    var name = el.tagName.toLowerCase();
    var ref = ${JSON.stringify(REFERRAL_CLIENT_REFERENCE_PREFIX)} + token;
    function taken(cur) {
      return !!cur && cur.indexOf(${JSON.stringify(REFERRAL_CLIENT_REFERENCE_PREFIX)}) !== 0;
    }
    if (name === "a") {
      var url;
      try { url = new URL(el.href); } catch (e) { return; }
      if (LINK_HOSTS.indexOf(url.hostname) < 0) return;
      var changed = false;
      var cur = url.searchParams.get(LINK_PARAM);
      if (!taken(cur) && cur !== ref) {
        url.searchParams.set(LINK_PARAM, ref);
        changed = true;
      }
      var promo = url.searchParams.get(PROMO_PARAM);
      var want = discount ? discount.code : null;
      if ((!promo || written[promo]) && promo !== want) {
        if (want) {
          url.searchParams.set(PROMO_PARAM, want);
          written[want] = true;
        } else {
          url.searchParams.delete(PROMO_PARAM);
        }
        changed = true;
      }
      if (changed) el.href = url.href;
    } else if (name === "stripe-buy-button" || name === "stripe-pricing-table") {
      var attr = el.getAttribute("client-reference-id");
      if (taken(attr) || attr === ref) return;
      // Both components watch this attribute and forward a changed value to
      // their checkout, so setting it is enough even once they have rendered.
      el.setAttribute("client-reference-id", ref);
    }
  }

  function scan(root) {
    if (root.nodeType !== 1) return;
    tag(root);
    var found = root.querySelectorAll(${JSON.stringify(links.selector)});
    for (var i = 0; i < found.length; i++) tag(found[i]);
  }

  // A bar at the bottom of the page saying what the visitor gets and the code,
  // for programs that ask for it. In its own shadow root, so the Merchant's
  // styles and this one's never meet. Closed for good for that code.
  var CLOSED = "__supaffi_banner_closed";
  var bar = null;
  var waiting = false;
  function closed(code) {
    try { return window.localStorage.getItem(CLOSED) === code; } catch (e) { return false; }
  }
  function banner() {
    if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
    bar = null;
    var d = discount;
    if (!d || !d.banner || !confirmed || closed(d.code)) return;
    if (!document.body) {
      if (!waiting) document.addEventListener("DOMContentLoaded", banner);
      waiting = true;
      return;
    }
    // Its own shadow root or nothing: without one its styles would reach the
    // Merchant's page. "all:initial" keeps the page's styles off it in turn,
    // and the z-index stays under the consent banners that sit at the top of
    // the range, so it never covers an Accept or Reject button.
    if (!document.body.attachShadow) return;
    var host = document.createElement("div");
    host.setAttribute("style", "all:initial;position:fixed;left:0;right:0;bottom:0;z-index:2147483000");
    var root = host.attachShadow({ mode: "open" });
    var style = document.createElement("style");
    style.textContent = ${JSON.stringify(BANNER_CSS)};
    var box = document.createElement("div");
    box.setAttribute("class", "bar");
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", "Discount");
    var text = document.createElement("p");
    text.appendChild(document.createTextNode(d.name ? d.name + "\u2019s code " : "Code "));
    var code = document.createElement("strong");
    code.textContent = d.code;
    text.appendChild(code);
    text.appendChild(document.createTextNode(" gives " + (d.newCustomersOnly ? "new customers " : "you ") + d.label + " at checkout."));
    var close = document.createElement("button");
    close.setAttribute("type", "button");
    close.setAttribute("aria-label", "Dismiss discount");
    close.textContent = "\u00d7";
    close.addEventListener("click", function () {
      try { window.localStorage.setItem(CLOSED, d.code); } catch (e) {}
      if (host.parentNode) host.parentNode.removeChild(host);
      if (bar === host) bar = null;
    });
    box.appendChild(text);
    box.appendChild(close);
    root.appendChild(style);
    root.appendChild(box);
    bar = host;
    document.body.appendChild(host);
  }

  // Picks up a newer click made in another tab since this page loaded.
  function refresh() {
    var t = readHeld();
    if (!t || t === seen) return;
    seen = t;
    if (t === token) return;
    token = t;
    // Written by another tab moments ago, but anything on the site can write
    // the cookie, so the banner waits for the app here as on a fresh page.
    discount = readDiscount(t);
    confirmed = !discount;
    expose();
    scan(document.documentElement);
    if (confirmed) return show();
    // The older affiliate's banner goes now, not once the app answers.
    if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
    bar = null;
    check(t, 0);
  }

  // Asks the app whether the held discount still holds, then shows its banner.
  // \`retries\` asks again a moment later while the app cannot tell yet, as
  // while an affiliate's first code is still being made.
  function check(asked, retries) {
    return fetch(${discountUrl} + encodeURIComponent(asked))
      .then(function (res) {
        if (res.status === 503 && retries > 0) {
          setTimeout(function () { if (token === asked) check(asked, retries - 1); }, 2500);
          return LATER;
        }
        return res.ok ? res.json() : null;
      })
      .catch(function () { return null; })
      .then(function (data) {
        // Asked again later, or a newer click in another tab took over.
        if (data === LATER || token !== asked) return;
        confirmed = true;
        // No answer keeps the held discount; an answer replaces it.
        if (data) {
          discount = discountFor(data.discount, asked);
          remember(discount);
          expose();
          scan(document.documentElement);
        }
        show();
      });
  }

  // The banner is extra: a page that breaks it (a wrapped createElement, no
  // shadow DOM) must still have its links tagged, which run before it.
  function show() {
    try { banner(); } catch (e) {}
  }

  function run(t) {
    if (!t) return;
    token = t;
    expose();
    scan(document.documentElement);
    show();
    // Elements added later (single-page apps, async embeds) get tagged too.
    if (window.MutationObserver) {
      new MutationObserver(function (records) {
        for (var i = 0; i < records.length; i++) {
          for (var j = 0; j < records[i].addedNodes.length; j++) scan(records[i].addedNodes[j]);
        }
      }).observe(document.documentElement, { childList: true, subtree: true });
    }
    // Coming back to a page left open (or restored from the back button)
    // re-reads the cookie, since a newer affiliate click may have replaced it.
    document.addEventListener("visibilitychange", refresh);
    // A link whose href changed after load still carries the reference.
    ["click", "auxclick"].forEach(function (type) {
      document.addEventListener(type, function (e) {
        refresh();
        for (var n = e.target; n; n = n.parentNode) {
          if (n.nodeType === 1 && n.tagName.toLowerCase() === "a") return tag(n);
        }
      }, true);
    });
  }

  // Without ?via= the held token is all there is. With it, the fresh token
  // replaces the held one, so links are tagged once it has arrived.
  if (!code) {
    run(token);
    if (confirmed) return;
    return check(token, 0);
  }

  fetch(${trackUrl} + encodeURIComponent(code) + (token ? "&token=" + encodeURIComponent(token) : ""))
    .then(function (res) { return res.ok ? res.json() : null; })
    .catch(function () { return null; })
    .then(function (data) {
      // No new click (throttled, a retired code, offline): the held one stands,
      // and a discount it holds is checked as on any other page.
      if (!data || !data.referralToken) {
        run(token);
        if (!confirmed && token) check(token, 0);
        return;
      }
      window.supaffi = window.supaffi || {};
      window.supaffi.referralToken = data.referralToken;
      document.cookie = ${JSON.stringify(`${REFERRAL_COOKIE}=`)} + data.referralToken + attrs(60 * 60 * 24 * 90);
      seen = readHeld();
      // A click with no discount clears the last one, so an older
      // affiliate's code does not ride along with this one's referral.
      discount = discountFor(data.discount, data.referralToken);
      confirmed = true;
      remember(discount);
      run(data.referralToken);
      // The affiliate's first code is being made: asked for once it has had
      // time, and again if it is not there yet.
      if (data.discountPending) setTimeout(function () { if (token === data.referralToken) check(data.referralToken, 2); }, 2500);
    });
})();
`.trim();

  return new NextResponse(script, {
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      // Short enough that a changed or removed Merchant domain stops being
      // served within the hour. Vary on Host because one instance answers
      // for every Merchant, and a shared cache must not hand one Merchant's
      // script to another's site.
      "Cache-Control": "public, max-age=3600",
      Vary: "Host",
    },
  });
}
