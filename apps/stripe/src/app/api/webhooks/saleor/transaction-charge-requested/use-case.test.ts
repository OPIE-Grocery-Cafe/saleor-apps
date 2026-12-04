import { err, ok } from "neverthrow";
import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mockedAppConfigRepo } from "@/__tests__/mocks/app-config-repo";
import { mockedSaleorAppId, mockedSaleorTransactionId } from "@/__tests__/mocks/constants";
import { mockStripeProblemReporter } from "@/__tests__/mocks/mock-stripe-problem-reporter";
import { mockedStripePaymentIntentId } from "@/__tests__/mocks/mocked-stripe-payment-intent-id";
import { mockedStripePaymentIntentsApi } from "@/__tests__/mocks/mocked-stripe-payment-intents-api";
import { mockedSaleorApiUrl } from "@/__tests__/mocks/saleor-api-url";
import { getMockedTransactionChargeRequestedEvent } from "@/__tests__/mocks/saleor-events/transaction-charge-requested-event";
import {
  AppIsNotConfiguredResponse,
  BrokenAppResponse,
} from "@/app/api/webhooks/saleor/saleor-webhook-responses";
import { StripeAPIError } from "@/modules/stripe/stripe-api-error";
import { type IStripePaymentIntentsApiFactory } from "@/modules/stripe/types";
import { ChargeFailureResult } from "@/modules/transaction-result/failure-result";
import { ChargeSuccessResult } from "@/modules/transaction-result/success-result";

import { TransactionChargeRequestedUseCase } from "./use-case";
import { TransactionChargeRequestedUseCaseResponses } from "./use-case-response";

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

describe("TransactionChargeRequestedUseCase", () => {
  const stripePaymentIntentsApiFactory = {
    create: () => mockedStripePaymentIntentsApi,
  } satisfies IStripePaymentIntentsApiFactory;

  beforeEach(() => {
    vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockResolvedValue(
      ok({ currency: "usd", amount_capturable: 15_000 } as Stripe.PaymentIntent),
    );
  });

  it("Calls Stripe PaymentIntent API to capture payment intent and returns ChargeSuccess when payment intent is captured successfully", async () => {
    const spy = vi
      .spyOn(mockedStripePaymentIntentsApi, "capturePaymentIntent")
      .mockImplementationOnce(async () =>
        ok({
          amount: 100,
          currency: "usd",
          id: mockedStripePaymentIntentId.toString(), // stripe doesn't expect to get branded type here
          status: "succeeded",
        } as Stripe.PaymentIntent),
      );

    const uc = new TransactionChargeRequestedUseCase({
      appConfigRepo: mockedAppConfigRepo,
      stripePaymentIntentsApiFactory,
    });

    const result = await uc.execute({
      saleorApiUrl: mockedSaleorApiUrl,
      appId: mockedSaleorAppId,
      event: getMockedTransactionChargeRequestedEvent(),
      problemReporter: mockStripeProblemReporter,
    });

    expect(result._unsafeUnwrap()).toBeInstanceOf(
      TransactionChargeRequestedUseCaseResponses.Success,
    );

    expect(result._unsafeUnwrap().transactionResult).toBeInstanceOf(ChargeSuccessResult);

    expect(spy).toHaveBeenCalledWith({
      id: mockedStripePaymentIntentId,
      amountToCapture: 10_000,
    });
  });

  it("Calls Stripe PaymentIntent API to capture payment intent and returns ChargeFailureResult when payment intent capture fails", async () => {
    const spy = vi
      .spyOn(mockedStripePaymentIntentsApi, "capturePaymentIntent")
      .mockImplementationOnce(async () => err(new StripeAPIError("Error from Stripe API")));

    const uc = new TransactionChargeRequestedUseCase({
      appConfigRepo: mockedAppConfigRepo,
      stripePaymentIntentsApiFactory,
    });

    const result = await uc.execute({
      saleorApiUrl: mockedSaleorApiUrl,
      appId: mockedSaleorAppId,
      event: getMockedTransactionChargeRequestedEvent(),
      problemReporter: mockStripeProblemReporter,
    });

    expect(result._unsafeUnwrap()).toBeInstanceOf(
      TransactionChargeRequestedUseCaseResponses.Failure,
    );
    expect(result._unsafeUnwrap().transactionResult).toBeInstanceOf(ChargeFailureResult);

    expect(spy).toHaveBeenCalledWith({
      id: mockedStripePaymentIntentId,
      amountToCapture: 10_000,
    });
  });

  it("rejects a charge request above Stripe's capturable amount without calling capture", async () => {
    vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockResolvedValueOnce(
      ok({ currency: "usd", amount_capturable: 9_999 } as Stripe.PaymentIntent),
    );
    const capture = vi.spyOn(mockedStripePaymentIntentsApi, "capturePaymentIntent");
    const uc = new TransactionChargeRequestedUseCase({
      appConfigRepo: mockedAppConfigRepo,
      stripePaymentIntentsApiFactory,
    });

    const result = await uc.execute({
      saleorApiUrl: mockedSaleorApiUrl,
      appId: mockedSaleorAppId,
      event: getMockedTransactionChargeRequestedEvent(),
      problemReporter: mockStripeProblemReporter,
    });

    expect(result._unsafeUnwrap()).toBeInstanceOf(
      TransactionChargeRequestedUseCaseResponses.Failure,
    );
    expect(capture).not.toHaveBeenCalled();
  });

  it("refuses a USD charge under $0.50 without calling Stripe", async () => {
    const getPaymentIntent = vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent");
    const capture = vi.spyOn(mockedStripePaymentIntentsApi, "capturePaymentIntent");

    getPaymentIntent.mockClear();
    capture.mockClear();

    const uc = new TransactionChargeRequestedUseCase({
      appConfigRepo: mockedAppConfigRepo,
      stripePaymentIntentsApiFactory,
    });

    const result = await uc.execute({
      saleorApiUrl: mockedSaleorApiUrl,
      appId: mockedSaleorAppId,
      event: {
        ...getMockedTransactionChargeRequestedEvent(),
        action: { amount: 0.49, currency: "usd" },
      },
      problemReporter: mockStripeProblemReporter,
    });

    const response = result._unsafeUnwrap();

    expect(response).toBeInstanceOf(TransactionChargeRequestedUseCaseResponses.Failure);
    expect(response.transactionResult).toBeInstanceOf(ChargeFailureResult);
    expect(
      (response as InstanceType<typeof TransactionChargeRequestedUseCaseResponses.Failure>).error,
    ).toMatchObject({
      stripeCode: "amount_below_minimum",
      stripeParam: "amount_to_capture",
    });
    expect(getPaymentIntent).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it.each([
    { amount: 0.5, amountToCapture: 50 },
    { amount: 6.58, amountToCapture: 658 },
  ])(
    "captures a USD charge of $amount as exactly $amountToCapture minor units",
    async ({ amount, amountToCapture }) => {
      const capture = vi
        .spyOn(mockedStripePaymentIntentsApi, "capturePaymentIntent")
        .mockImplementationOnce(async () =>
          ok({
            amount: amountToCapture,
            currency: "usd",
            id: mockedStripePaymentIntentId.toString(),
            status: "succeeded",
          } as Stripe.PaymentIntent),
        );

      capture.mockClear();

      const uc = new TransactionChargeRequestedUseCase({
        appConfigRepo: mockedAppConfigRepo,
        stripePaymentIntentsApiFactory,
      });

      const result = await uc.execute({
        saleorApiUrl: mockedSaleorApiUrl,
        appId: mockedSaleorAppId,
        event: {
          ...getMockedTransactionChargeRequestedEvent(),
          action: { amount, currency: "USD" },
        },
        problemReporter: mockStripeProblemReporter,
      });

      expect(result._unsafeUnwrap()).toBeInstanceOf(
        TransactionChargeRequestedUseCaseResponses.Success,
      );
      expect(capture).toHaveBeenCalledExactlyOnceWith({
        id: mockedStripePaymentIntentId,
        amountToCapture,
      });
    },
  );

  it("Returns 'MissingConfigErrorResponse' if config not found for specified channel", async () => {
    const spy = vi
      .spyOn(mockedAppConfigRepo, "getStripeConfig")
      .mockImplementationOnce(async () => ok(null));

    const uc = new TransactionChargeRequestedUseCase({
      appConfigRepo: mockedAppConfigRepo,
      stripePaymentIntentsApiFactory,
    });

    const responsePayload = await uc.execute({
      saleorApiUrl: mockedSaleorApiUrl,
      appId: mockedSaleorAppId,
      event: getMockedTransactionChargeRequestedEvent(),
      problemReporter: mockStripeProblemReporter,
    });

    const err = responsePayload._unsafeUnwrapErr();

    expect(spy).toHaveBeenCalledOnce();

    expect(err).toBeInstanceOf(AppIsNotConfiguredResponse);
  });

  it("Returns 'BrokenAppResponse' when currency coming from Stripe is not supported", async () => {
    vi.spyOn(mockedStripePaymentIntentsApi, "capturePaymentIntent").mockImplementation(async () =>
      ok({
        amount: 100,
        currency: "abc",
        status: "succeeded",
      } as Stripe.PaymentIntent),
    );
    const uc = new TransactionChargeRequestedUseCase({
      appConfigRepo: mockedAppConfigRepo,
      stripePaymentIntentsApiFactory,
    });

    const response = await uc.execute({
      saleorApiUrl: mockedSaleorApiUrl,
      appId: mockedSaleorAppId,
      event: getMockedTransactionChargeRequestedEvent(),
      problemReporter: mockStripeProblemReporter,
    });

    expect(response._unsafeUnwrapErr()).toBeInstanceOf(BrokenAppResponse);
  });

  it("Throws error when Saleor event has no transaction", async () => {
    const saleorEvent = { ...getMockedTransactionChargeRequestedEvent(), transaction: null };

    const uc = new TransactionChargeRequestedUseCase({
      appConfigRepo: mockedAppConfigRepo,
      stripePaymentIntentsApiFactory,
    });

    await expect(
      uc.execute({
        saleorApiUrl: mockedSaleorApiUrl,
        appId: mockedSaleorAppId,
        event: saleorEvent,
        problemReporter: mockStripeProblemReporter,
      }),
    ).rejects.toThrowErrorMatchingInlineSnapshot(
      `[MissingTransactionError: Transaction not found in event]`,
    );
  });

  it("Throws error when Saleor event has no channel for Saleor Checkout or Order", async () => {
    const saleorEvent = {
      ...getMockedTransactionChargeRequestedEvent(),
      transaction: {
        checkout: null,
        order: null,
        pspReference: mockedStripePaymentIntentId,
        id: mockedSaleorTransactionId,
      },
    };

    const uc = new TransactionChargeRequestedUseCase({
      appConfigRepo: mockedAppConfigRepo,
      stripePaymentIntentsApiFactory,
    });

    await expect(
      uc.execute({
        saleorApiUrl: mockedSaleorApiUrl,
        appId: mockedSaleorAppId,
        event: saleorEvent,
        problemReporter: mockStripeProblemReporter,
      }),
    ).rejects.toThrowErrorMatchingInlineSnapshot(
      `[MissingChannelIdError: Channel ID not found in event Checkout or Order]`,
    );
  });
});
