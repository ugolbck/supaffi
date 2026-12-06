import type { CheckoutGuide } from "@/lib/checkoutGuide";
import { DISCOUNT_COOKIE, REFERRAL_COOKIE } from "@/lib/referral";

/**
 * The text behind "Copy AI prompt", one per snippet.
 *
 * This replaces a single "brief for a developer" that lived in its own card
 * asking whether the reader was the person who touches the code. Almost
 * nobody forwards a brief to a colleague any more; they paste it into an
 * assistant. So the prompt sits on the code it describes, and it is written
 * as an instruction to that assistant rather than as a note to a human.
 */
export function trackingScriptPrompt(input: { websiteUrl: string; scriptTag: string }): string {
  return [
    `Add affiliate tracking to my website (${input.websiteUrl}).`,
    "",
    "Put this script tag in the <head> of every page a visitor can land on:",
    "",
    input.scriptTag,
    "",
    "Do not defer or lazy-load it, and do not move it into a click handler.",
  ].join("\n");
}

export function checkoutPrompt(input: { guide: CheckoutGuide }): string {
  const { snippet, prompt } = input.guide;
  return [
    `Update my ${prompt.provider} code so affiliate referrals are attributed.`,
    "",
    "Wherever the checkout session is created server side, read the referral",
    "cookie and pass it through in the session metadata, like this:",
    "",
    snippet,
    "",
    "Keep any metadata that is already being set.",
    "",
    "When a visitor came through an affiliate link that applies the",
    `affiliate's discount, the ${DISCOUNT_COOKIE} cookie holds it as`,
    "URL-encoded JSON. If it parses, and its",
    `\`token\` equals the ${REFERRAL_COOKIE} cookie, apply its \`ref\``,
    `to the same session with \`${prompt.discount}\`. If the provider`,
    "refuses the session because of it, create the session again without it.",
    "",
    `If the site only uses ${prompt.hosted}, change nothing here. The tracking script already covers them.`,
  ].join("\n");
}
