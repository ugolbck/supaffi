// The parts of Polar's webhook payloads Supaffi reads, pinned to API version
// 2026-10 (api.ts). Amounts are integers in the currency's smallest unit.

type Metadata = Record<string, string | number | boolean> | null | undefined;

export type PolarOrder = {
  id: string;
  created_at: string;
  /** purchase, subscription_create, subscription_cycle, subscription_cycle_after_trial, subscription_update, subscription_meter_cycle, subscription_cancel */
  billing_reason: string;
  /** After discount, before tax. */
  net_amount: number;
  /**
   * The customer's balance used on the order: negative when their credit paid
   * part of it, positive when it collected an amount they owed.
   */
  applied_balance_amount?: number;
  /** Cumulative, before tax. */
  refunded_amount: number;
  /** After discounts and taxes. */
  total_amount?: number;
  /**
   * Polar's fee on the order, in platform_fee_currency, which is the
   * organization's settlement currency, not necessarily the order's. Polar
   * computes it in a background job after the order is paid, so order.paid
   * usually carries 0 (server/polar/order/service.py, create_order_balance).
   */
  platform_fee_amount?: number;
  platform_fee_currency?: string | null;
  currency: string;
  subscription_id: string | null;
  product_id: string | null;
  checkout_id?: string | null;
  /** The discount the order used: an affiliate's code when it is one Supaffi knows. */
  discount_id?: string | null;
  metadata: Metadata;
  customer?: { email?: string | null; metadata?: Metadata } | null;
  subscription?: { metadata?: Metadata } | null;
};

export type PolarSubscription = { id: string };

export type PolarEvent = { type: string; data: unknown };

/**
 * What the customer paid before tax: the net amount with their balance
 * applied. Polar refunds up to this figure and marks the order fully refunded
 * at it (Order.refundable_amount in polar/models/order.py).
 */
export function polarPaidAmount(order: PolarOrder): number {
  return Math.max(0, order.net_amount + (order.applied_balance_amount ?? 0));
}

/**
 * Polar's fee on an order, when the order carries one in its own currency.
 *
 * The Order schema has "platform_fee_amount: Platform fee amount in cents" and
 * "platform_fee_currency: Currency of the platform fee" (polar.sh/docs,
 * api-reference/orders/get, and the order.paid webhook). Polar sets them when
 * it books the order's balance, a low priority job queued once the order is
 * paid, in the organization's settlement currency
 * (server/polar/order/service.py, create_order_balance). So an order.paid
 * payload usually reports 0, which is read as no fee reported, and a fee in
 * another currency is never converted. The fee is charged on what the customer
 * paid, tax included.
 */
export function polarReportedFee(order: PolarOrder): { feeMinor: number; chargeMinor: number } | null {
  const fee = order.platform_fee_amount ?? 0;
  if (fee <= 0 || order.platform_fee_currency?.toLowerCase() !== order.currency.toLowerCase()) return null;
  const paid = polarPaidAmount(order);
  const charged = (order.total_amount ?? paid) + (order.applied_balance_amount ?? 0);
  return { feeMinor: fee, chargeMinor: Math.max(paid, charged) };
}

/** The exclusion flag (CONTEXT.md), wherever the owner set it. */
export function hasPolarExclusionFlag(...sources: Metadata[]): boolean {
  return sources.some((metadata) => metadata?.supaffi === "false" || metadata?.supaffi === false);
}
