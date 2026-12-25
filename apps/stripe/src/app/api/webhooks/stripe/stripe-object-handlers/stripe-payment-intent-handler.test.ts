import { err, ok } from "neverthrow";
import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  mockedSaleorSchemaVersionNotSupportingPaymentMethodDetails,
  mockedSaleorTransactionId,
} from "@/__tests__/mocks/constants";
import { getMockedRecordedTransaction } from "@/__tests__/mocks/mocked-recorded-transaction";
import { mockedStripePaymentIntentId } from "@/__tests__/mocks/mocked-stripe-payment-intent-id";
import { mockedStripePaymentIntentsApi } from "@/__tests__/mocks/mocked-stripe-payment-intents-api";
import {
  mockedStripeCardPaymentMethod,
  mockedStripeOtherPaymentMethod,
} from "@/__tests__/mocks/mocked-stripe-payment-method";
import { MockedTransactionRecorder } from "@/__tests__/mocks/mocked-transaction-recorder";
import { mockedSaleorApiUrl } from "@/__tests__/mocks/saleor-api-url";
import { getMockedPaymentIntentAmountCapturableUpdatedEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-amount-capturable-updated";
import { getMockedPaymentIntentPaymentCanceledEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-canceled";
import { getMockedPaymentIntentPaymentFailedEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-failed";
import { getMockedPaymentIntentProcessingEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-processing";
import { getMockedPaymentIntentRequiresActionEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-requires-action";
import { getMockedPaymentIntentSucceededEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-succeeded";
import { createResolvedTransactionFlow } from "@/modules/resolved-transaction-flow";
import { TransactionRecorderError } from "@/modules/transactions-recording/repositories/transaction-recorder-repo";

import { StripePaymentIntentHandler } from "./stripe-payment-intent-handler";

describe("StripePaymentIntentHandler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should return NotSupportedEventError for unsupported event", async () => {
    const mockTransactionRecorder = new MockedTransactionRecorder();
    const event = {
      type: "payment_intent.created",
    } as unknown as Stripe.Event;

    const handler = new StripePaymentIntentHandler();

    const result = await handler.processPaymentIntentEvent({
      event,
      stripeEnv: "LIVE",
      transactionRecorder: mockTransactionRecorder,
      appId: "appId",
      saleorApiUrl: mockedSaleorApiUrl,
      stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
    });

    expect(result._unsafeUnwrapErr()).toBeInstanceOf(
      StripePaymentIntentHandler.NotSupportedEventError,
    );
  });

  describe("processPaymentIntentEvent", () => {
    it("fails the webhook so Stripe retries when status persistence loses its mapping", async () => {
      const recorder = new MockedTransactionRecorder();

      recorder.transactions = {
        [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
          resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
        }),
      };
      vi.spyOn(recorder, "recordStatus").mockResolvedValue(
        err(new TransactionRecorderError.TransactionMissingError("mapping disappeared")),
      );

      const result = await new StripePaymentIntentHandler().processPaymentIntentEvent({
        event: getMockedPaymentIntentSucceededEvent(),
        transactionRecorder: recorder,
        appId: "appId",
        saleorApiUrl: mockedSaleorApiUrl,
        stripeEnv: "LIVE",
        stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
      });

      expect(result._unsafeUnwrapErr()).toBeInstanceOf(
        TransactionRecorderError.TransactionMissingError,
      );
    });

    it("records a stale status event as an observable successful no-op", async () => {
      const recorder = new MockedTransactionRecorder();

      recorder.transactions = {
        [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
          resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
        }),
      };
      vi.spyOn(recorder, "recordStatus").mockResolvedValue(ok("stale" as const));
      vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockResolvedValue(
        ok({ id: mockedStripePaymentIntentId, payment_method: mockedStripeCardPaymentMethod }),
      );

      const result = await new StripePaymentIntentHandler().processPaymentIntentEvent({
        event: getMockedPaymentIntentSucceededEvent(),
        transactionRecorder: recorder,
        appId: "appId",
        saleorApiUrl: mockedSaleorApiUrl,
        stripeEnv: "LIVE",
        stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
      });

      expect(result.isOk()).toBe(true);
      // A stale status is only logged: the event is still reported to Saleor.
      const reports = result._unsafeUnwrap();

      expect(reports).toHaveLength(1);
      expect(reports[0].resolveEventReportVariables()).toMatchObject({
        type: "CHARGE_SUCCESS",
        pspReference: getMockedPaymentIntentSucceededEvent().data.object.id,
      });
    });

    it("reports the event without card details when Stripe's PaymentIntent read names another PaymentIntent", async () => {
      const recorder = new MockedTransactionRecorder();

      recorder.transactions = {
        [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
          resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
        }),
      };
      vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(async () =>
        ok({ id: "pi_ANOTHER", payment_method: mockedStripeCardPaymentMethod }),
      );
      const event = getMockedPaymentIntentSucceededEvent();
      const handler = new StripePaymentIntentHandler();
      const warnSpy = vi.spyOn(handler.logger, "warn");

      const result = await handler.processPaymentIntentEvent({
        event,
        transactionRecorder: recorder,
        appId: "appId",
        saleorApiUrl: mockedSaleorApiUrl,
        stripeEnv: "LIVE",
        stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
      });

      expect(result.isOk()).toBe(true);
      const variables = result._unsafeUnwrap()[0].resolveEventReportVariables();

      expect(variables).toMatchObject({
        type: "CHARGE_SUCCESS",
        pspReference: event.data.object.id,
      });
      expect(variables.saleorPaymentMethodDetailsInput).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(
        "Stripe returned a different PaymentIntent - falling back to null as payment method details",
      );
    });

    describe("type: payment_intent.succeeded", () => {
      it.each([
        createResolvedTransactionFlow("AUTHORIZATION"),
        createResolvedTransactionFlow("CHARGE"),
      ])(
        "should resolve fields with type: 'CHARGE' from Stripe event properly for '%s' flow",
        async (resolvedTransactionFlow) => {
          const mockTransactionRecorder = new MockedTransactionRecorder();

          mockTransactionRecorder.transactions = {
            [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
              resolvedTransactionFlow,
            }),
          };

          vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(
            async () =>
              ok({
                id: mockedStripePaymentIntentId,
                payment_method: mockedStripeCardPaymentMethod,
              }),
          );

          const event = getMockedPaymentIntentSucceededEvent();
          const amountToUse = 123_312;
          const amountExpected = 123.312; // Converted to Saleor float

          event.data.object.amount_received = amountToUse;

          const handler = new StripePaymentIntentHandler();
          const result = await handler.processPaymentIntentEvent({
            event,
            transactionRecorder: mockTransactionRecorder,
            appId: "appId",
            saleorApiUrl: mockedSaleorApiUrl,
            stripeEnv: "LIVE",
            stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
          });

          const { type, amount, pspReference, time, saleorPaymentMethodDetailsInput } = result
            ._unsafeUnwrap()[0]
            .resolveEventReportVariables();

          expect(type).toBe("CHARGE_SUCCESS");
          // comes from mock
          expect(amount.currency).toStrictEqual("IQD");
          expect(amount.amount).toStrictEqual(amountExpected);
          expect(pspReference).toStrictEqual(event.data.object.id);
          expect(time).toStrictEqual("2025-02-01T00:00:00.000Z");
          expect(saleorPaymentMethodDetailsInput).toStrictEqual({
            card: {
              brand: "visa",
              expMonth: 12,
              expYear: 2025,
              lastDigits: "4242",
              name: "Visa",
            },
          });
        },
      );

      it("reports what Stripe released after a capture below the authorization, after the charge", async () => {
        const mockTransactionRecorder = new MockedTransactionRecorder();

        mockTransactionRecorder.transactions = {
          [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
            resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
          }),
        };
        vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(
          async () =>
            ok({ id: mockedStripePaymentIntentId, payment_method: mockedStripeCardPaymentMethod }),
        );

        // OPI-415: authorized 17.78 at checkout, captured 17.03 after picking.
        const event = getMockedPaymentIntentSucceededEvent();

        event.data.object.currency = "usd";
        event.data.object.amount = 1778;
        event.data.object.amount_received = 1703;
        event.data.object.amount_capturable = 0;

        const result = await new StripePaymentIntentHandler().processPaymentIntentEvent({
          event,
          transactionRecorder: mockTransactionRecorder,
          appId: "appId",
          saleorApiUrl: mockedSaleorApiUrl,
          stripeEnv: "LIVE",
          stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
        });

        const [charge, released, ...rest] = result
          ._unsafeUnwrap()
          .map((report) => report.resolveEventReportVariables());

        expect(rest).toStrictEqual([]);
        expect(charge).toStrictEqual(
          expect.objectContaining({
            type: "CHARGE_SUCCESS",
            amount: expect.objectContaining({ amount: 17.03, currency: "USD" }),
          }),
        );
        expect(released).toStrictEqual(
          expect.objectContaining({
            type: "CANCEL_SUCCESS",
            amount: expect.objectContaining({ amount: 0.75, currency: "USD" }),
            // The same PaymentIntent, so a redelivery is one Saleor already has.
            pspReference: event.data.object.id,
            time: charge.time,
            transactionId: charge.transactionId,
            // The captured part keeps the actions the charge gave it (a refund).
            actions: null,
            saleorPaymentMethodDetailsInput: null,
          }),
        );
      });

      it("reports only the charge when Stripe captured the whole authorization", async () => {
        const mockTransactionRecorder = new MockedTransactionRecorder();

        mockTransactionRecorder.transactions = {
          [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
            resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
          }),
        };
        vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(
          async () =>
            ok({ id: mockedStripePaymentIntentId, payment_method: mockedStripeCardPaymentMethod }),
        );

        const event = getMockedPaymentIntentSucceededEvent();

        event.data.object.currency = "usd";
        event.data.object.amount = 1703;
        event.data.object.amount_received = 1703;
        event.data.object.amount_capturable = 0;

        const result = await new StripePaymentIntentHandler().processPaymentIntentEvent({
          event,
          transactionRecorder: mockTransactionRecorder,
          appId: "appId",
          saleorApiUrl: mockedSaleorApiUrl,
          stripeEnv: "LIVE",
          stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
        });

        expect(
          result._unsafeUnwrap().map((report) => report.resolveEventReportVariables().type),
        ).toStrictEqual(["CHARGE_SUCCESS"]);
      });
    });

    describe("type: payment_intent.processing", () => {
      it.each([
        {
          resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
          expectedType: "AUTHORIZATION_REQUEST",
        },
        {
          resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
          expectedType: "CHARGE_REQUEST",
        },
      ])(
        "should resolve fields with type: $expectedType from Stripe event properly for $resolvedTransactionFlow flow",
        async ({ resolvedTransactionFlow, expectedType }) => {
          const event = getMockedPaymentIntentProcessingEvent();
          const mockTransactionRecorder = new MockedTransactionRecorder();

          mockTransactionRecorder.transactions = {
            [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
              resolvedTransactionFlow,
            }),
          };

          vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(
            async () =>
              ok({
                id: mockedStripePaymentIntentId,
                payment_method: mockedStripeOtherPaymentMethod,
              }),
          );

          const amountToUse = 123_30;
          const amountExpected = 12330; // Converted to Saleor float

          event.data.object.amount = amountToUse;

          const handler = new StripePaymentIntentHandler();
          const result = await handler.processPaymentIntentEvent({
            event,
            transactionRecorder: mockTransactionRecorder,
            appId: "appId",
            saleorApiUrl: mockedSaleorApiUrl,
            stripeEnv: "LIVE",
            stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
          });

          const { type, amount, pspReference, time, saleorPaymentMethodDetailsInput } = result
            ._unsafeUnwrap()[0]
            .resolveEventReportVariables();

          expect(type).toBe(expectedType);
          // comes from mock
          expect(amount.currency).toStrictEqual("JPY");
          // Converted to Saleor float
          expect(amount.amount).toStrictEqual(amountExpected);
          expect(pspReference).toStrictEqual(event.data.object.id);
          expect(time).toStrictEqual("2025-02-01T00:00:00.000Z");
          expect(saleorPaymentMethodDetailsInput).toStrictEqual({
            other: {
              name: "sepa_debit",
            },
          });
        },
      );
    });

    describe("type: payment_intent.requires_action", () => {
      it.each([
        {
          resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
          expectedType: "AUTHORIZATION_ACTION_REQUIRED",
        },
        {
          resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
          expectedType: "CHARGE_ACTION_REQUIRED",
        },
      ])(
        "should resolve fields with type: $expectedType from Stripe event properly for $resolvedTransactionFlow flow",
        async ({ resolvedTransactionFlow, expectedType }) => {
          const mockTransactionRecorder = new MockedTransactionRecorder();

          mockTransactionRecorder.transactions = {
            [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
              resolvedTransactionFlow,
            }),
          };

          vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(
            async () =>
              ok({
                id: mockedStripePaymentIntentId,
                payment_method: null,
              }),
          );

          const event = getMockedPaymentIntentRequiresActionEvent();
          const amountToUse = 123_367;
          const amountExpected = 12.3367; // Converted to Saleor float

          event.data.object.amount = amountToUse;

          const handler = new StripePaymentIntentHandler();

          const result = await handler.processPaymentIntentEvent({
            event,
            transactionRecorder: mockTransactionRecorder,
            appId: "appId",
            saleorApiUrl: mockedSaleorApiUrl,
            stripeEnv: "LIVE",
            stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
          });

          const { type, amount, pspReference, time, saleorPaymentMethodDetailsInput } = result
            ._unsafeUnwrap()[0]
            .resolveEventReportVariables();

          expect(type).toBe(expectedType);
          // comes from mock
          expect(amount.currency).toStrictEqual("UYW");
          expect(amount.amount).toStrictEqual(amountExpected);
          expect(pspReference).toStrictEqual(event.data.object.id);
          expect(time).toStrictEqual("2025-02-01T00:00:00.000Z");
          expect(saleorPaymentMethodDetailsInput).toBeNull();
        },
      );
    });

    describe("type: payment_intent.amount_capturable_updated", () => {
      it.each([
        {
          resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
          expectedType: "AUTHORIZATION_SUCCESS",
        },
        {
          resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
          expectedType: "AUTHORIZATION_SUCCESS",
        },
      ])(
        "should resolve fields with type: $expectedType from Stripe event properly for $resolvedTransactionFlow flow",
        async ({ resolvedTransactionFlow, expectedType }) => {
          const mockTransactionRecorder = new MockedTransactionRecorder();

          mockTransactionRecorder.transactions = {
            [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
              resolvedTransactionFlow,
            }),
          };

          vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(
            async () =>
              ok({
                id: mockedStripePaymentIntentId,
                payment_method: "pm_1MockedOtherPaymentMethod",
              }),
          );

          const event = getMockedPaymentIntentAmountCapturableUpdatedEvent();
          const amountToUse = 123_30;
          const amountExpected = 123.3; // Converted to Saleor float

          event.data.object.amount_capturable = amountToUse;

          const handler = new StripePaymentIntentHandler();
          const result = await handler.processPaymentIntentEvent({
            event,
            transactionRecorder: mockTransactionRecorder,
            appId: "appId",
            saleorApiUrl: mockedSaleorApiUrl,
            stripeEnv: "LIVE",
            stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
          });

          const { type, amount, pspReference, time, saleorPaymentMethodDetailsInput } = result
            ._unsafeUnwrap()[0]
            .resolveEventReportVariables();

          expect(type).toBe(expectedType);
          // comes from mock
          expect(amount.currency).toStrictEqual("USD");
          expect(amount.amount).toStrictEqual(amountExpected);
          expect(pspReference).toStrictEqual(event.data.object.id);
          expect(time).toStrictEqual("2025-02-01T00:00:00.000Z");
          expect(saleorPaymentMethodDetailsInput).toBeNull();
        },
      );
    });

    describe("type: payment_intent.payment_failed", () => {
      it.each([
        {
          resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
          expectedType: "AUTHORIZATION_FAILURE",
        },
        {
          resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
          expectedType: "CHARGE_FAILURE",
        },
      ])(
        "should resolve fields with type: $expectedType from Stripe event properly for $resolvedTransactionFlow flow",
        async ({ resolvedTransactionFlow, expectedType }) => {
          const mockTransactionRecorder = new MockedTransactionRecorder();

          mockTransactionRecorder.transactions = {
            [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
              resolvedTransactionFlow,
              saleorSchemaVersion: mockedSaleorSchemaVersionNotSupportingPaymentMethodDetails,
            }),
          };

          vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(
            async () =>
              ok({
                id: mockedStripePaymentIntentId,
                payment_method: mockedStripeOtherPaymentMethod,
              }),
          );

          const event = getMockedPaymentIntentPaymentFailedEvent();
          const amountToUse = 123_30;
          const amountExpected = 123.3; // Converted to Saleor float

          event.data.object.amount = amountToUse;

          const handler = new StripePaymentIntentHandler();
          const result = await handler.processPaymentIntentEvent({
            event,
            transactionRecorder: mockTransactionRecorder,
            appId: "appId",
            saleorApiUrl: mockedSaleorApiUrl,
            stripeEnv: "LIVE",
            stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
          });

          const { type, amount, pspReference, time, saleorPaymentMethodDetailsInput } = result
            ._unsafeUnwrap()[0]
            .resolveEventReportVariables();

          expect(type).toBe(expectedType);
          // comes from mock
          expect(amount.currency).toStrictEqual("USD");
          expect(amount.amount).toStrictEqual(amountExpected);
          expect(pspReference).toStrictEqual(event.data.object.id);
          expect(time).toStrictEqual("2025-02-01T00:00:00.000Z");
          expect(saleorPaymentMethodDetailsInput).toBeNull();
        },
      );
    });

    describe("type: payment_intent.payment_failed with Stripe's decline detail", () => {
      const googlePayDecline = {
        type: "card_error",
        code: "card_declined",
        decline_code: "authentication_required",
        message: "Your card was declined. This transaction requires authentication.",
        payment_method: {
          type: "card",
          billing_details: { name: "Test Customer", email: "customer@example.com" },
          card: { last4: "4242", wallet: { type: "google_pay" } },
        },
      } as unknown as Stripe.PaymentIntent.LastPaymentError;

      const expectedMessage =
        "Payment intent failed (type card_error, code card_declined, decline authentication_required, wallet google_pay, method card)";

      const processFailedEvent = async ({
        resolvedTransactionFlow,
        lastPaymentError,
      }: {
        resolvedTransactionFlow: ReturnType<typeof createResolvedTransactionFlow>;
        lastPaymentError: Stripe.PaymentIntent.LastPaymentError | null;
      }) => {
        const mockTransactionRecorder = new MockedTransactionRecorder();

        mockTransactionRecorder.transactions = {
          [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
            resolvedTransactionFlow,
            saleorSchemaVersion: mockedSaleorSchemaVersionNotSupportingPaymentMethodDetails,
          }),
        };

        const event = getMockedPaymentIntentPaymentFailedEvent();

        event.data.object.last_payment_error = lastPaymentError;
        event.data.object.client_secret = "pi_secret_should_not_be_logged";

        const handler = new StripePaymentIntentHandler();
        const warnSpy = vi.spyOn(handler.logger, "warn");
        const result = await handler.processPaymentIntentEvent({
          event,
          transactionRecorder: mockTransactionRecorder,
          appId: "appId",
          saleorApiUrl: mockedSaleorApiUrl,
          stripeEnv: "LIVE",
          stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
        });

        return {
          variables: result._unsafeUnwrap()[0].resolveEventReportVariables(),
          warnSpy,
        };
      };

      it("reports a declined Google Pay authorization with Stripe's codes and logs them", async () => {
        const { variables, warnSpy } = await processFailedEvent({
          resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
          lastPaymentError: googlePayDecline,
        });

        expect(variables.type).toBe("AUTHORIZATION_FAILURE");
        expect(variables.message).toBe(expectedMessage);
        expect(variables.actions).toStrictEqual(["CANCEL"]);

        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith("Stripe PaymentIntent failed", {
          stripePaymentIntentId: mockedStripePaymentIntentId,
          saleorTransactionId: mockedSaleorTransactionId,
          type: "card_error",
          code: "card_declined",
          declineCode: "authentication_required",
          wallet: "google_pay",
          paymentMethodType: "card",
        });

        const logged = JSON.stringify(warnSpy.mock.calls);

        expect(logged).not.toContain("Your card was declined");
        expect(logged).not.toContain("4242");
        expect(logged).not.toContain("customer@example.com");
        expect(logged).not.toContain("Test Customer");
        expect(logged).not.toContain("pi_secret_should_not_be_logged");
      });

      it("reports a declined charge with the same codes", async () => {
        const { variables } = await processFailedEvent({
          resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
          lastPaymentError: googlePayDecline,
        });

        expect(variables.type).toBe("CHARGE_FAILURE");
        expect(variables.message).toBe(expectedMessage);
        expect(variables.actions).toStrictEqual(["CHARGE"]);
      });

      it("keeps the plain message when Stripe gives no last_payment_error", async () => {
        const { variables, warnSpy } = await processFailedEvent({
          resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
          lastPaymentError: null,
        });

        expect(variables.type).toBe("AUTHORIZATION_FAILURE");
        expect(variables.message).toBe("Payment intent failed");
        expect(warnSpy).toHaveBeenCalledWith("Stripe PaymentIntent failed", {
          stripePaymentIntentId: mockedStripePaymentIntentId,
          saleorTransactionId: mockedSaleorTransactionId,
        });
      });

      it("leaves values that are not code-shaped out of the message and the log", async () => {
        const { variables, warnSpy } = await processFailedEvent({
          resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
          lastPaymentError: {
            type: "card_error",
            code: "Card Declined",
            decline_code: `pi_${"a".repeat(70)}`,
            payment_method: { type: "card", card: { wallet: null } },
          } as unknown as Stripe.PaymentIntent.LastPaymentError,
        });

        expect(variables.message).toBe("Payment intent failed (type card_error, method card)");
        expect(warnSpy).toHaveBeenCalledWith("Stripe PaymentIntent failed", {
          stripePaymentIntentId: mockedStripePaymentIntentId,
          saleorTransactionId: mockedSaleorTransactionId,
          type: "card_error",
          paymentMethodType: "card",
        });
      });
    });

    describe("card details by Saleor version", () => {
      const card = {
        card: { brand: "visa", expMonth: 12, expYear: 2025, lastDigits: "4242", name: "Visa" },
      };

      it.each([
        {
          version: "3.22",
          saleorSchemaVersion: [3, 22] as const,
          sends: "the card",
          expected: card,
        },
        {
          version: "3.23",
          saleorSchemaVersion: [3, 23] as const,
          sends: "the card",
          expected: card,
        },
        { version: "4.0", saleorSchemaVersion: [4, 0] as const, sends: "the card", expected: card },
        {
          version: "3.21",
          saleorSchemaVersion: [3, 21] as const,
          sends: "no card",
          expected: null,
        },
      ])(
        "reports $sends on the authorization and the charge for Saleor $version",
        async ({ saleorSchemaVersion, expected }) => {
          const mockTransactionRecorder = new MockedTransactionRecorder();

          mockTransactionRecorder.transactions = {
            [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
              saleorSchemaVersion: [...saleorSchemaVersion],
            }),
          };
          vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockResolvedValue(
            ok({ id: mockedStripePaymentIntentId, payment_method: mockedStripeCardPaymentMethod }),
          );

          const handler = new StripePaymentIntentHandler();
          const authorized = getMockedPaymentIntentAmountCapturableUpdatedEvent();
          const charged = getMockedPaymentIntentSucceededEvent();

          charged.data.object.amount_received = charged.data.object.amount;

          for (const event of [authorized, charged]) {
            const result = await handler.processPaymentIntentEvent({
              event,
              transactionRecorder: mockTransactionRecorder,
              appId: "appId",
              saleorApiUrl: mockedSaleorApiUrl,
              stripeEnv: "LIVE",
              stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
            });

            expect(
              result._unsafeUnwrap()[0].resolveEventReportVariables()
                .saleorPaymentMethodDetailsInput,
            ).toStrictEqual(expected);
          }
        },
      );
    });

    describe("type: payment_intent.canceled", () => {
      it.each([
        {
          resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
          expectedType: "CANCEL_SUCCESS",
        },
        {
          resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
          expectedType: "CANCEL_SUCCESS",
        },
      ])(
        "should resolve fields with type: $expectedType from Stripe event properly for $resolvedTransactionFlow flow",
        async ({ resolvedTransactionFlow, expectedType }) => {
          const event = getMockedPaymentIntentPaymentCanceledEvent();
          const mockTransactionRecorder = new MockedTransactionRecorder();

          mockTransactionRecorder.transactions = {
            [mockedStripePaymentIntentId]: getMockedRecordedTransaction({
              saleorSchemaVersion: mockedSaleorSchemaVersionNotSupportingPaymentMethodDetails,
              resolvedTransactionFlow,
            }),
          };

          vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(
            async () =>
              ok({
                id: mockedStripePaymentIntentId,
                payment_method: mockedStripeCardPaymentMethod,
              }),
          );

          const amountToUse = 123_30;
          const amountExpected = 123.3; // Converted to Saleor float

          event.data.object.amount = amountToUse;

          const handler = new StripePaymentIntentHandler();
          const result = await handler.processPaymentIntentEvent({
            event,
            transactionRecorder: mockTransactionRecorder,
            appId: "appId",
            saleorApiUrl: mockedSaleorApiUrl,
            stripeEnv: "LIVE",
            stripePaymentIntentsApi: mockedStripePaymentIntentsApi,
          });

          const { type, amount, pspReference, time, saleorPaymentMethodDetailsInput } = result
            ._unsafeUnwrap()[0]
            .resolveEventReportVariables();

          expect(type).toBe(expectedType);
          // comes from mock
          expect(amount.currency).toStrictEqual("USD");
          expect(amount.amount).toStrictEqual(amountExpected);
          expect(pspReference).toStrictEqual(event.data.object.id);
          expect(time).toStrictEqual("2025-02-01T00:00:00.000Z");
          expect(saleorPaymentMethodDetailsInput).toBeNull();
        },
      );
    });
  });
});
