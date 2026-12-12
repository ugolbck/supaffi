import type Stripe from "stripe";
import type { ReportedFee } from "@/lib/worker/commissionBase";
import { isTransientStripeError, stripeErrorLabel } from "@/lib/payments/stripe/errors";

// How long a succeeded charge may go without its balance transaction before
// the sale stops waiting for it and earns on its full amount. Stripe creates
// it "after the payment succeeds, but asynchronously in the background" with
// the default capture method (Stripe docs, expand/use-cases.md), which is
// seconds, not hours.
const BALANCE_TRANSACTION_WAIT_MS = 60 * 60 * 1000;

/**
 * Stripe's fee on the payment behind a sale, as its balance transaction
 * reports it.
 *
 * `fee` is "Fees (in the smallest currency unit) paid for this transaction"
 * on the Balance Transaction (Stripe docs, api/balance_transactions/object),
 * and the charge's `balance_transaction` is the one "that describes the impact
 * of this charge on your account balance (not including refunds or disputes)"
 * (api/charges/object). Read through the PaymentIntent with
 * `latest_charge.balance_transaction` expanded, the way Stripe's own guide
 * reads a payment's fee (expand/use-cases.md).
 *
 * The balance transaction is in the account's settlement currency: a charge in
 * another currency is converted into it, with the rate in `exchange_rate`
 * (Stripe docs, currencies.md, "Transaction currency and settlement", and
 * api/balance_transactions/object). A fee
 * in another currency than the sale's is not used: amounts are never
 * converted, so the sale earns on its full amount instead.
 *
 * Null, so the sale earns on its full amount, when there is no payment to
 * read, the key cannot read balance transactions (`balance_read`, "GET
 * /v1/balance_transactions/{id} | balance_read", keys/permissions-reference.md,
 * the Balance row on the key form), the fee is in another currency, or it is
 * reported as nothing. IC+ accounts are an example of the last: they "can't
 * retrieve payment fee information from the balance transaction"
 * (expand/use-cases.md).
 *
 * Throws, so the event is retried, on an outage, and while a charge that just
 * succeeded has no balance transaction yet: with the default capture method
 * "the `balance_transaction` field in the Charge object might be `null`
 * immediately after confirmation" (expand/use-cases.md). After an hour it stops
 * waiting and returns null, so a sale is never lost to a fee that never came.
 */
export async function stripePaymentFee(
  stripe: Stripe,
  paymentIntentId: string | null,
  currency: string,
  now: Date = new Date()
): Promise<ReportedFee> {
  if (!paymentIntentId) return null;
  let charge: Stripe.Charge;
  try {
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge.balance_transaction"] });
    if (!intent.latest_charge || typeof intent.latest_charge === "string") return null;
    charge = intent.latest_charge;
  } catch (err) {
    if (isTransientStripeError(err)) {
      throw new Error(`[worker] could not reach Stripe for the fee on payment ${paymentIntentId} (${stripeErrorLabel(err)}), so the event is retried`);
    }
    console.warn(
      `[worker] could not read the fee on payment ${paymentIntentId} (${stripeErrorLabel(err)}), so it earns on the full sale. Replacing the Stripe key in settings lets Supaffi read fees.`
    );
    return null;
  }

  const transaction = charge.balance_transaction;
  if (!transaction) {
    if (charge.status === "succeeded" && now.getTime() - charge.created * 1000 < BALANCE_TRANSACTION_WAIT_MS) {
      throw new Error(`[worker] Stripe has not reported the fee on payment ${paymentIntentId} yet, so the event is retried`);
    }
    console.warn(`[worker] Stripe reported no fee on payment ${paymentIntentId}, so it earns on the full sale`);
    return null;
  }
  if (typeof transaction === "string") return null;
  if (transaction.currency.toLowerCase() !== currency.toLowerCase()) {
    console.info(
      `[worker] the fee on payment ${paymentIntentId} is in ${transaction.currency}, not the sale's ${currency}, so it earns on the full sale`
    );
    return null;
  }
  if (transaction.fee <= 0) return null;
  return { feeMinor: transaction.fee, chargeMinor: charge.amount };
}

/**
 * Whether the key can read the fees a program after fees needs, for the
 * program form. One list call with the smallest page.
 */
export async function stripeFeeAccess(
  stripe: Stripe
): Promise<{ ok: true } | { ok: false; error: string; keyLacksPermission?: true }> {
  try {
    await stripe.balanceTransactions.list({ limit: 1 });
    return { ok: true };
  } catch (err) {
    if (isTransientStripeError(err)) return { ok: false, error: "Could not reach Stripe to check it can read fees." };
    return { ok: false, error: "Your Stripe key can't read payment fees.", keyLacksPermission: true };
  }
}
