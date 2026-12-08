import { describe, expect, it } from "vitest";

import { resolveReleasedAuthorizationFromStripePaymentIntent } from "./resolve-released-authorization-from-stripe-payment-intent";

describe("resolveReleasedAuthorizationFromStripePaymentIntent", () => {
  it.each([
    // Captured below the authorization: Stripe released the rest (production order #8).
    { status: "succeeded", amount: 95, amount_received: 86, released: 0.09 },
    { status: "succeeded", amount: 1778, amount_received: 1703, released: 0.75 },
  ])(
    "returns the remainder of a PaymentIntent captured for $amount_received of $amount",
    ({ released, ...paymentIntent }) => {
      const money = resolveReleasedAuthorizationFromStripePaymentIntent({
        ...paymentIntent,
        currency: "usd",
      })._unsafeUnwrap();

      expect(money).toStrictEqual(expect.objectContaining({ amount: released, currency: "USD" }));
    },
  );

  it.each([
    // Captured in full, or charged at once: nothing left to release.
    { status: "succeeded", amount: 1703, amount_received: 1703 },
    // Not captured yet: the authorization is still live, Stripe has released nothing.
    { status: "requires_capture", amount: 1778, amount_received: 0 },
    { status: "processing", amount: 1778, amount_received: 0 },
    // A cancelled PaymentIntent's whole amount is reported by payment_intent.canceled instead.
    { status: "canceled", amount: 1778, amount_received: 0 },
  ])("returns null for a $status PaymentIntent that received $amount_received of $amount", (pi) => {
    expect(
      resolveReleasedAuthorizationFromStripePaymentIntent({
        ...pi,
        currency: "usd",
      })._unsafeUnwrap(),
    ).toBeNull();
  });
});
