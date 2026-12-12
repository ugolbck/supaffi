import { Prisma } from "@prisma/client";
import { minorUnitsToMajor } from "@/lib/money";

/**
 * The fee a payment provider reported for one payment, in the sale's own
 * currency and minor units, next to the amount it was charged on. Null when
 * the provider reported none, in another currency, or could not be read. Each
 * adapter reads its own (src/lib/payments/stripe/paymentFee.ts, the Polar
 * order), and never converts a currency.
 */
export type ReportedFee = { feeMinor: number; chargeMinor: number } | null;

/** The fee columns a commission is written with. */
export type FeeFields = {
  afterFees: boolean;
  paymentFee: Prisma.Decimal | null;
  feeTakenOff: Prisma.Decimal | null;
};

/**
 * What a commission is computed on: the sale, minus the payment provider's fee
 * when the program asks for it.
 *
 * The one place the base changes. A rate, a fixed reward or a tier applies to
 * the `baseMinor` this returns, never to the sale directly.
 *
 * The fee is charged on the whole payment, tax, shipping and anything else on
 * it included, while the sale a commission earns on is often only part of it.
 * So only the sale's share of the fee is taken off, in proportion to the
 * payment: on a payment that is all sale, that is the whole fee.
 *
 * A fee that was not reported, or reported as nothing, takes nothing off, and
 * the row says so (`afterFees` with no `feeTakenOff`). No rate is ever assumed
 * in its place.
 *
 * A refund does not give the fee back. Stripe keeps it: "Stripe's processing
 * fees from the original transaction aren't refunded" (Stripe docs,
 * refunds.md). So the fee taken off stays recorded, and a refund prorates the
 * after-fee commission by the same rule as any other (reversal.ts). A
 * dispute's own fee is a separate charge on the account and is not taken off.
 */
export function commissionBase(input: {
  saleMinor: number;
  currency: string;
  afterFees: boolean;
  fee: ReportedFee;
}): { baseMinor: number; fields: FeeFields } {
  const { saleMinor, currency, afterFees, fee } = input;
  if (!afterFees) return { baseMinor: saleMinor, fields: { afterFees: false, paymentFee: null, feeTakenOff: null } };
  if (!fee || fee.feeMinor <= 0 || fee.chargeMinor <= 0 || saleMinor <= 0) {
    return { baseMinor: saleMinor, fields: { afterFees: true, paymentFee: null, feeTakenOff: null } };
  }
  const share = Math.min(saleMinor, fee.chargeMinor) / fee.chargeMinor;
  const takenMinor = Math.min(saleMinor, Math.round(fee.feeMinor * share));
  return {
    baseMinor: saleMinor - takenMinor,
    fields: {
      afterFees: true,
      paymentFee: new Prisma.Decimal(minorUnitsToMajor(fee.feeMinor, currency)),
      feeTakenOff: new Prisma.Decimal(minorUnitsToMajor(takenMinor, currency)),
    },
  };
}
