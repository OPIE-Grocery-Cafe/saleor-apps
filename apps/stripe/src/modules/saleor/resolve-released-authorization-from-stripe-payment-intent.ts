import { ok, type Result } from "neverthrow";

import { createStripePaymentIntentStatus } from "../stripe/stripe-payment-intent-status";
import { SaleorMoney } from "./saleor-money";

/**
 * What Stripe released of a PaymentIntent's authorization when it was captured for less.
 *
 * The app captures a PaymentIntent at most once (it never asks Stripe for multiple captures), and Stripe
 * releases whatever that capture left for good. The capture's CHARGE_SUCCESS takes only the
 * captured amount out of Saleor's authorized amount, so Saleor keeps showing the rest as authorized
 * until the app reports it as CANCEL_SUCCESS. OPIE captures the final amount after the order is
 * picked, usually below what it authorized at checkout, so most orders leave such a remainder, and
 * the account-deletion purge waited on it (OPI-415).
 *
 * `null` when nothing was released: the PaymentIntent is not `succeeded`, or it received its whole
 * amount.
 */
export const resolveReleasedAuthorizationFromStripePaymentIntent = (paymentIntent: {
  amount: number;
  amount_received: number;
  currency: string;
  status: string;
}): Result<SaleorMoney | null, InstanceType<typeof SaleorMoney.ValidationError>> => {
  if (createStripePaymentIntentStatus(paymentIntent.status) !== "succeeded") {
    return ok(null);
  }

  const released = paymentIntent.amount - paymentIntent.amount_received;

  if (released <= 0) {
    return ok(null);
  }

  return SaleorMoney.createFromStripe({ amount: released, currency: paymentIntent.currency });
};
