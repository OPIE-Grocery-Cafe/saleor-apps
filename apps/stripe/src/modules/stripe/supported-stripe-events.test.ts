import { ok } from "neverthrow";
import type Stripe from "stripe";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getMockedRecordedTransaction } from "@/__tests__/mocks/mocked-recorded-transaction";
import { mockedStripePaymentIntentId } from "@/__tests__/mocks/mocked-stripe-payment-intent-id";
import { mockedStripePaymentIntentsApi } from "@/__tests__/mocks/mocked-stripe-payment-intents-api";
import { mockedStripeCardPaymentMethod } from "@/__tests__/mocks/mocked-stripe-payment-method";
import { MockedTransactionRecorder } from "@/__tests__/mocks/mocked-transaction-recorder";
import { mockedSaleorApiUrl } from "@/__tests__/mocks/saleor-api-url";
import { getMockedChargeRefundUpdatedEvent } from "@/__tests__/mocks/stripe-events/mocked-charge-refund-updated";
import { getMockedPaymentIntentAmountCapturableUpdatedEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-amount-capturable-updated";
import { getMockedPaymentIntentPaymentCanceledEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-canceled";
import { getMockedPaymentIntentPaymentFailedEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-failed";
import { getMockedPaymentIntentProcessingEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-processing";
import { getMockedPaymentIntentRequiresActionEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-requires-action";
import { getMockedPaymentIntentSucceededEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-succeeded";

import { StripePaymentIntentHandler } from "../../app/api/webhooks/stripe/stripe-object-handlers/stripe-payment-intent-handler";
import { StripeRefundHandler } from "../../app/api/webhooks/stripe/stripe-object-handlers/stripe-refund-handler";
import { supportedStripeEvents } from "./supported-stripe-events";

/*
 * The webhook endpoint subscribes to `supportedStripeEvents`. An event Stripe is told to send that no
 * handler accepts would be answered 500 and retried by Stripe for days, so every subscribed event
 * needs a fixture here and a handler that takes it.
 */
const fixtures: Record<string, () => Stripe.Event> = {
  "payment_intent.amount_capturable_updated": getMockedPaymentIntentAmountCapturableUpdatedEvent,
  "payment_intent.payment_failed": getMockedPaymentIntentPaymentFailedEvent,
  "payment_intent.processing": getMockedPaymentIntentProcessingEvent,
  "payment_intent.requires_action": getMockedPaymentIntentRequiresActionEvent,
  "payment_intent.succeeded": getMockedPaymentIntentSucceededEvent,
  "payment_intent.canceled": getMockedPaymentIntentPaymentCanceledEvent,
  "charge.refund.updated": getMockedChargeRefundUpdatedEvent,
};

describe("supportedStripeEvents", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("has a fixture for every subscribed event", () => {
    expect(Object.keys(fixtures).sort()).toStrictEqual([...supportedStripeEvents].sort());
  });

  it.each(supportedStripeEvents)("%s is accepted by the handler of its object", async (type) => {
    vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementation(async () =>
      ok({ payment_method: mockedStripeCardPaymentMethod }),
    );
    const event = fixtures[type]!();
    const transactionRecorder = new MockedTransactionRecorder();

    transactionRecorder.transactions = {
      [mockedStripePaymentIntentId]: getMockedRecordedTransaction(),
    };
    const common = {
      event,
      stripeEnv: "LIVE" as const,
      transactionRecorder,
      appId: "appId",
      saleorApiUrl: mockedSaleorApiUrl,
    };

    expect(event.type).toBe(type);
    const result =
      event.data.object.object === "refund"
        ? await new StripeRefundHandler().processRefundEvent(common)
        : await new StripePaymentIntentHandler().processPaymentIntentEvent({
            ...common,
            stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
          });

    expect(result.isOk()).toBe(true);
  });
});
