import { err, ok } from "neverthrow";
import Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";

import { mockedAppConfigRepo } from "@/__tests__/mocks/app-config-repo";
import { mockedSaleorAppId } from "@/__tests__/mocks/constants";
import { mockStripeProblemReporter } from "@/__tests__/mocks/mock-stripe-problem-reporter";
import { mockedStripePaymentIntentId } from "@/__tests__/mocks/mocked-stripe-payment-intent-id";
import { mockedStripePaymentIntentsApi } from "@/__tests__/mocks/mocked-stripe-payment-intents-api";
import { mockedSaleorApiUrl } from "@/__tests__/mocks/saleor-api-url";
import { getMockedTransactionCancelationRequestedEvent } from "@/__tests__/mocks/saleor-events/transaction-cancelation-request-event";
import { StripeInvalidRequestError } from "@/modules/stripe/stripe-api-error";
import { type IStripePaymentIntentsApiFactory } from "@/modules/stripe/types";

import { TransactionCancelationRequestedUseCase } from "./use-case";
import { TransactionCancelationRequestedUseCaseResponses } from "./use-case-response";

vi.mock("@saleor/app-problems", () => ({
  AppProblemsReporter: class {
    reportProblem() {
      return Promise.resolve({ isErr: () => false });
    }
    clearProblems() {
      return Promise.resolve({ isErr: () => false });
    }
  },
}));

vi.mock("@/lib/logger", () => ({
  createLogger: () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }),
}));

/** What Stripe answered on staging when asked to cancel a PaymentIntent its expiry had canceled. */
const alreadyCanceledRefusal = () =>
  new Stripe.errors.StripeInvalidRequestError({
    type: "invalid_request_error",
    code: "payment_intent_unexpected_state",
    message:
      "You cannot cancel this PaymentIntent because it has a status of canceled. Only a PaymentIntent with one of the following statuses may be canceled: requires_payment_method, requires_capture, requires_reauthorization, requires_confirmation, requires_action, expired, processing.",
  });

const paymentIntent = (fields: Partial<Stripe.PaymentIntent>) =>
  ({
    id: mockedStripePaymentIntentId.toString(),
    amount: 2352,
    amount_capturable: 0,
    amount_received: 0,
    currency: "usd",
    status: "canceled",
    canceled_at: 1793735762,
    cancellation_reason: "expired",
    ...fields,
  }) as Stripe.PaymentIntent;

const execute = () =>
  new TransactionCancelationRequestedUseCase({
    appConfigRepo: mockedAppConfigRepo,
    stripePaymentIntentsApiFactory: {
      create: () => mockedStripePaymentIntentsApi,
    } satisfies IStripePaymentIntentsApiFactory,
  }).execute({
    saleorApiUrl: mockedSaleorApiUrl,
    appId: mockedSaleorAppId,
    event: getMockedTransactionCancelationRequestedEvent(),
    problemReporter: mockStripeProblemReporter,
  });

describe("TransactionCancelationRequestedUseCase - PaymentIntent already canceled in Stripe", () => {
  it("Answers CANCEL_SUCCESS for the PaymentIntent's amount, with no time, when Stripe refuses because it is already canceled", async () => {
    vi.spyOn(mockedStripePaymentIntentsApi, "cancelPaymentIntent").mockResolvedValueOnce(
      err(alreadyCanceledRefusal()),
    );
    const getSpy = vi
      .spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent")
      .mockResolvedValueOnce(ok(paymentIntent({})));
    const reportSpy = vi.spyOn(mockStripeProblemReporter, "reportApiProblem");

    const response = (await execute())._unsafeUnwrap();

    expect(getSpy).toHaveBeenCalledWith({ id: mockedStripePaymentIntentId });
    expect(reportSpy).not.toHaveBeenCalled();
    expect(response).toBeInstanceOf(TransactionCancelationRequestedUseCaseResponses.Success);

    /*
     * The pspReference, type and amount the payment_intent.canceled webhook reported, so Saleor
     * takes it for that event. Were there none, the missing time makes Saleor date it now.
     */
    expect(response).toMatchObject({
      stripePaymentIntentId: mockedStripePaymentIntentId,
      saleorMoney: { amount: 23.52, currency: "USD" },
      timestamp: null,
      transactionResult: {
        result: "CANCEL_SUCCESS",
        message: "Payment intent was already cancelled in Stripe",
        actions: [],
      },
    });
  });

  it.each([
    {
      case: "Stripe refuses for another reason",
      refusal: () =>
        new Stripe.errors.StripeInvalidRequestError({
          type: "invalid_request_error",
          code: "resource_missing",
          message: "No such payment_intent",
        }),
      readsPaymentIntent: false,
      stored: () => ok(paymentIntent({})),
    },
    {
      case: "the PaymentIntent was captured, not canceled",
      refusal: alreadyCanceledRefusal,
      readsPaymentIntent: true,
      stored: () =>
        ok(paymentIntent({ status: "succeeded", amount_received: 2352, canceled_at: null })),
    },
    {
      case: "the PaymentIntent cannot be read",
      refusal: alreadyCanceledRefusal,
      readsPaymentIntent: true,
      stored: () =>
        err(
          new Stripe.errors.StripeConnectionError({
            type: "api_error",
            message: "Network down",
          }),
        ),
    },
  ])(
    "Answers CANCEL_FAILURE with Stripe's refusal when $case",
    async ({ refusal, readsPaymentIntent, stored }) => {
      vi.spyOn(mockedStripePaymentIntentsApi, "cancelPaymentIntent").mockResolvedValueOnce(
        err(refusal()),
      );
      const getSpy = vi
        .spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent")
        .mockResolvedValueOnce(stored());
      const reportSpy = vi.spyOn(mockStripeProblemReporter, "reportApiProblem");

      const response = (await execute())._unsafeUnwrap();

      expect(response).toBeInstanceOf(TransactionCancelationRequestedUseCaseResponses.Failure);
      expect(response).toHaveProperty("error", expect.any(StripeInvalidRequestError));
      expect(reportSpy).toHaveBeenCalledOnce();
      expect(getSpy).toHaveBeenCalledTimes(readsPaymentIntent ? 1 : 0);
      expect(response).toHaveProperty("transactionResult.result", "CANCEL_FAILURE");
    },
  );
});
