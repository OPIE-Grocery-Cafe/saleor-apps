import { type APL } from "@saleor/app-sdk/APL";
import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mockedAppConfigRepo } from "@/__tests__/mocks/app-config-repo";
import {
  mockAdyenWebhookUrl,
  mockedSaleorSchemaVersionNotSupportingPaymentMethodDetails,
  mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
  mockedSaleorTransactionId,
} from "@/__tests__/mocks/constants";
import { mockAuthData } from "@/__tests__/mocks/mock-auth-data";
import { mockedStripePaymentIntentId } from "@/__tests__/mocks/mocked-stripe-payment-intent-id";
import { mockedStripePaymentIntentsApi } from "@/__tests__/mocks/mocked-stripe-payment-intents-api";
import {
  mockedStripeCardPaymentMethod,
  mockedStripeOtherPaymentMethod,
} from "@/__tests__/mocks/mocked-stripe-payment-method";
import { MockedTransactionRecorder } from "@/__tests__/mocks/mocked-transaction-recorder";
import { getMockedChargeRefundUpdatedEvent } from "@/__tests__/mocks/stripe-events/mocked-charge-refund-updated";
import { getMockedPaymentIntentAmountCapturableUpdatedEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-amount-capturable-updated";
import { getMockedPaymentIntentPaymentCanceledEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-canceled";
import { getMockedPaymentIntentPaymentFailedEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-failed";
import { getMockedPaymentIntentProcessingEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-processing";
import { getMockedPaymentIntentRequiresActionEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-requires-action";
import { getMockedPaymentIntentSucceededEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-succeeded";
import { getMockedRefundUpdatedEvent } from "@/__tests__/mocks/stripe-events/mocked-refund-updated";
import { StripeProblemReporter } from "@/modules/app-problems";
import { createResolvedTransactionFlow } from "@/modules/resolved-transaction-flow";
import { createSaleorTransactionFlow } from "@/modules/saleor/saleor-transaction-flow";
import {
  type ITransactionEventReporter,
  TransactionEventReporterErrors,
  type TransactionEventReportResultResult,
} from "@/modules/saleor/transaction-event-reporter";
import { createStripePaymentIntentId } from "@/modules/stripe/stripe-payment-intent-id";
import { StripeWebhookManager } from "@/modules/stripe/stripe-webhook-manager";
import {
  type IStripeEventVerify,
  type IStripePaymentIntentsApiFactory,
} from "@/modules/stripe/types";
import { RecordedTransaction } from "@/modules/transactions-recording/domain/recorded-transaction";

import {
  StripeWebhookSeverErrorResponse,
  StripeWebhookSuccessResponse,
} from "./stripe-webhook-responses";
import { StripeWebhookUseCase } from "./use-case";
import { WebhookParams } from "./webhook-params";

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

const loggerMock = vi.hoisted(() => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  createLogger: () => loggerMock,
}));

const mockApl = {
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
  getAll: vi.fn(),
} satisfies APL;

const eventVerify = {
  verifyEvent: vi.fn(),
} satisfies IStripeEventVerify;

const webhookParams = WebhookParams.createFromWebhookUrl(mockAdyenWebhookUrl)._unsafeUnwrap();

const mockEventReporter = {
  reportTransactionEvent: vi.fn(),
} satisfies ITransactionEventReporter;

let instance: StripeWebhookUseCase;

const mockTransactionRecorder = new MockedTransactionRecorder();

const stripePaymentIntentsApiFactory = {
  create: () => mockedStripePaymentIntentsApi,
} satisfies IStripePaymentIntentsApiFactory;

describe("StripeWebhookUseCase - handling payment_intent.success event", () => {
  beforeEach(() => {
    mockApl.get.mockImplementation(async () => mockAuthData);
    mockTransactionRecorder.reset();

    instance = new StripeWebhookUseCase({
      apl: mockApl,
      appConfigRepo: mockedAppConfigRepo,
      webhookEventVerifyFactory: () => eventVerify,
      transactionEventReporterFactory() {
        return mockEventReporter;
      },
      problemReporterFactory: () => new StripeProblemReporter({} as never),
      transactionRecorder: mockTransactionRecorder,
      webhookManager: new StripeWebhookManager(),
      stripePaymentIntentsApiFactory,
    });

    vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(async () =>
      ok({
        id: mockedStripePaymentIntentId,
        payment_method: mockedStripeCardPaymentMethod,
      }),
    );
  });

  it("Reports CHARGE_SUCCESS transaction event to Saleor when resolvedFlow is CHARGE", async () => {
    const event = getMockedPaymentIntentSucceededEvent();
    const stripePiId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [stripePiId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: stripePiId,
        saleorTransactionFlow: createSaleorTransactionFlow("CHARGE"),
        resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [
          "REFUND",
        ],
        "amount": SaleorMoney {
          "amount": 1.013,
          "currency": "IQD",
        },
        "externalUrl": "https://dashboard.stripe.com/payments/pi_TEST_TEST_TEST",
        "message": "Payment intent has been successful",
        "pspReference": "pi_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": {
          "card": {
            "brand": "visa",
            "expMonth": 12,
            "expYear": 2025,
            "lastDigits": "4242",
            "name": "Visa",
          },
        },
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "CHARGE_SUCCESS",
      }
    `,
    );
  });

  it("Reports CHARGE_SUCCESS transaction event to Saleor when resolvedFlow is AUTHORIZATION", async () => {
    const event = getMockedPaymentIntentSucceededEvent();
    const stripePiId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [stripePiId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: stripePiId,
        saleorTransactionFlow: createSaleorTransactionFlow("AUTHORIZATION"),
        resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [
          "REFUND",
        ],
        "amount": SaleorMoney {
          "amount": 1.013,
          "currency": "IQD",
        },
        "externalUrl": "https://dashboard.stripe.com/payments/pi_TEST_TEST_TEST",
        "message": "Payment intent has been successful",
        "pspReference": "pi_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": {
          "card": {
            "brand": "visa",
            "expMonth": 12,
            "expYear": 2025,
            "lastDigits": "4242",
            "name": "Visa",
          },
        },
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "CHARGE_SUCCESS",
      }
    `,
    );
  });

  describe("captured below the authorization (OPI-415)", () => {
    const capturedBelowAuthorization = () => {
      const event = getMockedPaymentIntentSucceededEvent();
      const stripePiId = createStripePaymentIntentId(event.data.object.id);

      event.data.object.currency = "usd";
      event.data.object.amount = 1778;
      event.data.object.amount_received = 1703;
      event.data.object.amount_capturable = 0;
      eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));
      mockTransactionRecorder.transactions = {
        [stripePiId]: new RecordedTransaction({
          saleorTransactionId: mockedSaleorTransactionId,
          stripePaymentIntentId: stripePiId,
          saleorTransactionFlow: createSaleorTransactionFlow("AUTHORIZATION"),
          resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
          selectedPaymentMethod: "card",
          saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
        }),
      };
    };
    const reported = () =>
      vi
        .mocked(mockEventReporter.reportTransactionEvent)
        .mock.calls.map(([input]) => [input.type, input.amount.amount]);

    beforeEach(() => {
      mockEventReporter.reportTransactionEvent.mockReset();
    });

    it("reports what Stripe released even when Saleor already has the charge from the capture", async () => {
      capturedBelowAuthorization();
      // The charge request's answer already gave Saleor the CHARGE_SUCCESS.
      mockEventReporter.reportTransactionEvent
        .mockImplementationOnce(async () =>
          err(new TransactionEventReporterErrors.AlreadyReportedError("Event already reported")),
        )
        .mockImplementationOnce(async () => ok({ createdEventId: "RELEASE_EVENT_ID" }));

      const result = await instance.execute({
        rawBody: "TEST BODY",
        signatureHeader: "SIGNATURE",
        webhookParams: webhookParams,
      });

      expect(result._unsafeUnwrap()).toBeInstanceOf(StripeWebhookSuccessResponse);
      expect(reported()).toStrictEqual([
        ["CHARGE_SUCCESS", 17.03],
        ["CANCEL_SUCCESS", 0.75],
      ]);
    });

    it("keeps reporting the rest of the event after a conflict", async () => {
      capturedBelowAuthorization();
      loggerMock.error.mockClear();
      mockEventReporter.reportTransactionEvent
        .mockImplementationOnce(async () =>
          err(new TransactionEventReporterErrors.AuthorizationConflictError("conflict")),
        )
        .mockImplementationOnce(async () => ok({ createdEventId: "RELEASE_EVENT_ID" }));

      const result = await instance.execute({
        rawBody: "TEST BODY",
        signatureHeader: "SIGNATURE",
        webhookParams: webhookParams,
      });

      expect(result._unsafeUnwrap()).toBeInstanceOf(StripeWebhookSuccessResponse);
      // The release after the conflict is still reported, and nothing adjusts the authorization.
      expect(reported()).toStrictEqual([
        ["CHARGE_SUCCESS", 17.03],
        ["CANCEL_SUCCESS", 0.75],
      ]);
      expect(loggerMock.error).toHaveBeenCalledTimes(1);
      expect(loggerMock.error).toHaveBeenCalledWith(
        "Saleor refused a second authorization for the transaction",
        expect.objectContaining({
          pspReference: createStripePaymentIntentId(
            getMockedPaymentIntentSucceededEvent().data.object.id,
          ),
        }),
      );
    });

    it("answers 500 when the release can't be reported, so Stripe sends the event again", async () => {
      capturedBelowAuthorization();
      mockEventReporter.reportTransactionEvent
        .mockImplementationOnce(async () => ok({ createdEventId: "CHARGE_EVENT_ID" }))
        .mockImplementationOnce(async () =>
          err(new TransactionEventReporterErrors.ServerError("Saleor is down")),
        );

      const result = await instance.execute({
        rawBody: "TEST BODY",
        signatureHeader: "SIGNATURE",
        webhookParams: webhookParams,
      });

      expect(result._unsafeUnwrapErr()).toBeInstanceOf(StripeWebhookSeverErrorResponse);
      expect(reported()).toStrictEqual([
        ["CHARGE_SUCCESS", 17.03],
        ["CANCEL_SUCCESS", 0.75],
      ]);
    });

    it("on redelivery after only the charge was reported, Saleor receives only the release", async () => {
      // Saleor's side: event types it has stored, keyed like its idempotency check.
      const saleorEvents = new Set<string>();
      let saleorDown = true;

      mockEventReporter.reportTransactionEvent.mockImplementation(async (input) => {
        const key = `${input.type}:${input.amount.amount}`;

        if (saleorEvents.has(key)) {
          return err(
            new TransactionEventReporterErrors.AlreadyReportedError("Event already reported"),
          );
        }

        if (input.type === "CANCEL_SUCCESS" && saleorDown) {
          return err(new TransactionEventReporterErrors.ServerError("Saleor is down"));
        }

        saleorEvents.add(key);

        return ok({ createdEventId: key });
      });

      capturedBelowAuthorization();

      const firstDelivery = await instance.execute({
        rawBody: "TEST BODY",
        signatureHeader: "SIGNATURE",
        webhookParams: webhookParams,
      });

      expect(firstDelivery._unsafeUnwrapErr().getResponse().status).toBe(500);
      expect([...saleorEvents]).toStrictEqual(["CHARGE_SUCCESS:17.03"]);

      saleorDown = false;
      capturedBelowAuthorization();
      vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(async () =>
        ok({ id: mockedStripePaymentIntentId, payment_method: mockedStripeCardPaymentMethod }),
      );

      const redelivery = await instance.execute({
        rawBody: "TEST BODY",
        signatureHeader: "SIGNATURE",
        webhookParams: webhookParams,
      });

      expect(redelivery._unsafeUnwrap().getResponse().status).toBe(200);
      // The charge was skipped as already reported; only the release was newly created.
      expect([...saleorEvents]).toStrictEqual(["CHARGE_SUCCESS:17.03", "CANCEL_SUCCESS:0.75"]);
      expect(reported()).toStrictEqual([
        ["CHARGE_SUCCESS", 17.03],
        ["CANCEL_SUCCESS", 0.75],
        ["CHARGE_SUCCESS", 17.03],
        ["CANCEL_SUCCESS", 0.75],
      ]);
    });
  });

  it("answers 200 to an older PaymentIntent event delivered after a newer one was already reported", async () => {
    // Stripe does not guarantee order: payment_intent.processing arrives after payment_intent.succeeded.
    const event = getMockedPaymentIntentProcessingEvent();
    const stripePiId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));
    mockTransactionRecorder.transactions = {
      [stripePiId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: stripePiId,
        saleorTransactionFlow: createSaleorTransactionFlow("CHARGE"),
        resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
      }),
    };
    // The recorder already holds the newer succeeded status, so this one is stale.
    const recordStatusSpy = vi
      .spyOn(mockTransactionRecorder, "recordStatus")
      .mockResolvedValueOnce(ok("stale" as const));

    mockEventReporter.reportTransactionEvent.mockReset();
    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () =>
      ok({ createdEventId: "OLDER_EVENT_ID" }),
    );

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(recordStatusSpy).toHaveBeenCalledOnce();
    expect(result._unsafeUnwrap()).toBeInstanceOf(StripeWebhookSuccessResponse);
    expect(result._unsafeUnwrap().getResponse().status).toBe(200);
    // Reported with its own (older) time, so Saleor orders it before the newer event.
    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();
    expect(
      new Date(
        vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0].time as string,
      ).getTime(),
    ).toBe(new Date(event.created * 1000).getTime());
  });
});

describe("StripeWebhookUseCase - handling payment_intent.amount_capturable_updated event", () => {
  beforeEach(() => {
    mockApl.get.mockImplementation(async () => mockAuthData);
    mockTransactionRecorder.reset();
    vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(async () =>
      ok({
        id: mockedStripePaymentIntentId,
        payment_method: mockedStripeOtherPaymentMethod,
      }),
    );

    instance = new StripeWebhookUseCase({
      apl: mockApl,
      appConfigRepo: mockedAppConfigRepo,
      webhookEventVerifyFactory: () => eventVerify,
      transactionEventReporterFactory() {
        return mockEventReporter;
      },
      problemReporterFactory: () => new StripeProblemReporter({} as never),
      transactionRecorder: mockTransactionRecorder,
      webhookManager: new StripeWebhookManager(),
      stripePaymentIntentsApiFactory,
    });
  });

  it("Reports AUTHORIZATION_SUCCESS transaction event", async () => {
    const event = getMockedPaymentIntentAmountCapturableUpdatedEvent();

    const stripePiId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [stripePiId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: stripePiId,
        saleorTransactionFlow: createSaleorTransactionFlow("AUTHORIZATION"),
        resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [
          "CHARGE",
          "CANCEL",
        ],
        "amount": SaleorMoney {
          "amount": 10,
          "currency": "USD",
        },
        "externalUrl": "https://dashboard.stripe.com/payments/pi_TEST_TEST_TEST",
        "message": "Payment intent has been successful",
        "pspReference": "pi_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": {
          "other": {
            "name": "sepa_debit",
          },
        },
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "AUTHORIZATION_SUCCESS",
      }
    `,
    );
  });
});

describe("StripeWebhookUseCase - handling payment_intent.payment_failed event", () => {
  beforeEach(() => {
    mockApl.get.mockImplementation(async () => mockAuthData);
    mockTransactionRecorder.reset();

    vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(async () =>
      ok({
        id: mockedStripePaymentIntentId,
        payment_method: null,
      }),
    );

    instance = new StripeWebhookUseCase({
      apl: mockApl,
      appConfigRepo: mockedAppConfigRepo,
      webhookEventVerifyFactory: () => eventVerify,
      transactionEventReporterFactory() {
        return mockEventReporter;
      },
      problemReporterFactory: () => new StripeProblemReporter({} as never),
      transactionRecorder: mockTransactionRecorder,
      webhookManager: new StripeWebhookManager(),
      stripePaymentIntentsApiFactory,
    });
  });

  it("Reports CHARGE_FAILED transaction event to Saleor when resolvedFlow in CHARGE", async () => {
    const event = getMockedPaymentIntentPaymentFailedEvent();
    const stripePiId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [stripePiId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: stripePiId,
        saleorTransactionFlow: createSaleorTransactionFlow("CHARGE"),
        resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [
          "CHARGE",
        ],
        "amount": SaleorMoney {
          "amount": 10,
          "currency": "USD",
        },
        "externalUrl": "https://dashboard.stripe.com/payments/pi_TEST_TEST_TEST",
        "message": "Payment intent failed",
        "pspReference": "pi_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": null,
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "CHARGE_FAILURE",
      }
    `,
    );
  });

  it("Reports AUTHORIZATION_FAILED transaction event to Saleor when resolvedFlow in AUTHORIZATION", async () => {
    const event = getMockedPaymentIntentPaymentFailedEvent();
    const stripePiId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [stripePiId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: stripePiId,
        saleorTransactionFlow: createSaleorTransactionFlow("AUTHORIZATION"),
        resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [
          "CANCEL",
        ],
        "amount": SaleorMoney {
          "amount": 10,
          "currency": "USD",
        },
        "externalUrl": "https://dashboard.stripe.com/payments/pi_TEST_TEST_TEST",
        "message": "Payment intent failed",
        "pspReference": "pi_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": null,
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "AUTHORIZATION_FAILURE",
      }
    `,
    );
  });
});

describe("StripeWebhookUseCase - handling payment_intent.processing event", () => {
  beforeEach(() => {
    mockApl.get.mockImplementation(async () => mockAuthData);
    mockTransactionRecorder.reset();
    vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(async () =>
      ok({
        id: mockedStripePaymentIntentId,
        payment_method: mockedStripeCardPaymentMethod,
      }),
    );

    instance = new StripeWebhookUseCase({
      apl: mockApl,
      appConfigRepo: mockedAppConfigRepo,
      webhookEventVerifyFactory: () => eventVerify,
      transactionEventReporterFactory() {
        return mockEventReporter;
      },
      problemReporterFactory: () => new StripeProblemReporter({} as never),
      transactionRecorder: mockTransactionRecorder,
      webhookManager: new StripeWebhookManager(),
      stripePaymentIntentsApiFactory,
    });
  });

  it("Report CHARGE_REQUEST transaction event to Saleor when resolved flow is CHARGE", async () => {
    const event = getMockedPaymentIntentProcessingEvent();
    const stripePiId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [stripePiId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: stripePiId,
        saleorTransactionFlow: createSaleorTransactionFlow("CHARGE"),
        resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionNotSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [],
        "amount": SaleorMoney {
          "amount": 1013,
          "currency": "JPY",
        },
        "externalUrl": "https://dashboard.stripe.com/payments/pi_TEST_TEST_TEST",
        "message": "Payment intent is processing",
        "pspReference": "pi_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": null,
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "CHARGE_REQUEST",
      }
    `,
    );
  });

  it("Report AUTHORIZATION_REQUEST transaction event to Saleor when resolved flow is AUTHORIZATION", async () => {
    const event = getMockedPaymentIntentProcessingEvent();
    const stripePiId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [stripePiId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: stripePiId,
        saleorTransactionFlow: createSaleorTransactionFlow("AUTHORIZATION"),
        resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [],
        "amount": SaleorMoney {
          "amount": 1013,
          "currency": "JPY",
        },
        "externalUrl": "https://dashboard.stripe.com/payments/pi_TEST_TEST_TEST",
        "message": "Payment intent is processing",
        "pspReference": "pi_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": {
          "card": {
            "brand": "visa",
            "expMonth": 12,
            "expYear": 2025,
            "lastDigits": "4242",
            "name": "Visa",
          },
        },
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "AUTHORIZATION_REQUEST",
      }
    `,
    );
  });
});

describe("StripeWebhookUseCase - handling payment_intent.requires_action event", () => {
  beforeEach(() => {
    mockApl.get.mockImplementation(async () => mockAuthData);
    mockTransactionRecorder.reset();
    vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(async () =>
      ok({
        id: mockedStripePaymentIntentId,
        payment_method: mockedStripeCardPaymentMethod,
      }),
    );

    instance = new StripeWebhookUseCase({
      apl: mockApl,
      appConfigRepo: mockedAppConfigRepo,
      webhookEventVerifyFactory: () => eventVerify,
      transactionEventReporterFactory() {
        return mockEventReporter;
      },
      problemReporterFactory: () => new StripeProblemReporter({} as never),
      transactionRecorder: mockTransactionRecorder,
      webhookManager: new StripeWebhookManager(),
      stripePaymentIntentsApiFactory,
    });
  });

  it("Reports CHARGE_ACTION_REQUIRED transaction event to Saleor when resolved flow is CHARGE", async () => {
    const event = getMockedPaymentIntentRequiresActionEvent();
    const stripePiId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [stripePiId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: stripePiId,
        saleorTransactionFlow: createSaleorTransactionFlow("CHARGE"),
        resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [
          "CANCEL",
        ],
        "amount": SaleorMoney {
          "amount": 0.1,
          "currency": "UYW",
        },
        "externalUrl": "https://dashboard.stripe.com/payments/pi_TEST_TEST_TEST",
        "message": "Payment intent requires action",
        "pspReference": "pi_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": {
          "card": {
            "brand": "visa",
            "expMonth": 12,
            "expYear": 2025,
            "lastDigits": "4242",
            "name": "Visa",
          },
        },
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "CHARGE_ACTION_REQUIRED",
      }
    `,
    );
  });

  it("Reports AUTHORIZATION_ACTION_REQUIRED transaction event to Saleor when resolved flow in AUTHORIZATION", async () => {
    const event = getMockedPaymentIntentRequiresActionEvent();
    const stripePiId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [stripePiId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: stripePiId,
        saleorTransactionFlow: createSaleorTransactionFlow("AUTHORIZATION"),
        resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [
          "CANCEL",
        ],
        "amount": SaleorMoney {
          "amount": 0.1,
          "currency": "UYW",
        },
        "externalUrl": "https://dashboard.stripe.com/payments/pi_TEST_TEST_TEST",
        "message": "Payment intent requires action",
        "pspReference": "pi_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": {
          "card": {
            "brand": "visa",
            "expMonth": 12,
            "expYear": 2025,
            "lastDigits": "4242",
            "name": "Visa",
          },
        },
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "AUTHORIZATION_ACTION_REQUIRED",
      }
    `,
    );
  });
});

describe("StripeWebhookUseCase - handling payment_intent.canceled event", () => {
  beforeEach(() => {
    mockApl.get.mockImplementation(async () => mockAuthData);
    mockTransactionRecorder.reset();
    vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementationOnce(async () =>
      ok({
        id: mockedStripePaymentIntentId,
        payment_method: mockedStripeCardPaymentMethod,
      }),
    );

    instance = new StripeWebhookUseCase({
      apl: mockApl,
      appConfigRepo: mockedAppConfigRepo,
      webhookEventVerifyFactory: () => eventVerify,
      transactionEventReporterFactory() {
        return mockEventReporter;
      },
      problemReporterFactory: () => new StripeProblemReporter({} as never),
      transactionRecorder: mockTransactionRecorder,
      webhookManager: new StripeWebhookManager(),
      stripePaymentIntentsApiFactory,
    });
  });

  it("Reports CANCEL_SUCCESS transaction event to Saleor and resolvedFlow is CHARGE", async () => {
    const event = getMockedPaymentIntentPaymentCanceledEvent();
    const stripePiId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [stripePiId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: stripePiId,
        saleorTransactionFlow: createSaleorTransactionFlow("CHARGE"),
        resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionNotSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [],
        "amount": SaleorMoney {
          "amount": 10,
          "currency": "USD",
        },
        "externalUrl": "https://dashboard.stripe.com/payments/pi_TEST_TEST_TEST",
        "message": "Payment intent was cancelled",
        "pspReference": "pi_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": null,
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "CANCEL_SUCCESS",
      }
    `,
    );
  });

  it("Reports CANCEL_SUCCESS transaction event to Saleor and resolvedFlow is AUTHORIZATION", async () => {
    const event = getMockedPaymentIntentPaymentCanceledEvent();
    const stripePiId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [stripePiId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: stripePiId,
        saleorTransactionFlow: createSaleorTransactionFlow("AUTHORIZATION"),
        resolvedTransactionFlow: createResolvedTransactionFlow("AUTHORIZATION"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionNotSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [],
        "amount": SaleorMoney {
          "amount": 10,
          "currency": "USD",
        },
        "externalUrl": "https://dashboard.stripe.com/payments/pi_TEST_TEST_TEST",
        "message": "Payment intent was cancelled",
        "pspReference": "pi_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": null,
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "CANCEL_SUCCESS",
      }
    `,
    );
  });
});

describe("StripeWebhookUseCase - handling charge.refund.updated event", () => {
  beforeEach(() => {
    mockApl.get.mockImplementation(async () => mockAuthData);
    mockTransactionRecorder.reset();

    instance = new StripeWebhookUseCase({
      apl: mockApl,
      appConfigRepo: mockedAppConfigRepo,
      webhookEventVerifyFactory: () => eventVerify,
      transactionEventReporterFactory() {
        return mockEventReporter;
      },
      problemReporterFactory: () => new StripeProblemReporter({} as never),
      transactionRecorder: mockTransactionRecorder,
      webhookManager: new StripeWebhookManager(),
      stripePaymentIntentsApiFactory,
    });
  });

  it("Reports REFUND_SUCCESS transaction event when refund has status: success", async () => {
    const event = getMockedChargeRefundUpdatedEvent();

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [mockedStripePaymentIntentId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: mockedStripePaymentIntentId,
        saleorTransactionFlow: createSaleorTransactionFlow("CHARGE"),
        resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [
          "REFUND",
        ],
        "amount": SaleorMoney {
          "amount": 10,
          "currency": "USD",
        },
        "externalUrl": "https://dashboard.stripe.com/refunds/re_TEST_TEST_TEST",
        "message": "Refund was successful",
        "pspReference": "re_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": null,
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "REFUND_SUCCESS",
      }
    `,
    );
  });

  it("Reports REFUND_FAILURE transaction event when refund has status: failed", async () => {
    const event = getMockedChargeRefundUpdatedEvent({
      status: "failed",
    });

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [mockedStripePaymentIntentId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: mockedStripePaymentIntentId,
        saleorTransactionFlow: createSaleorTransactionFlow("CHARGE"),
        resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [
          "REFUND",
        ],
        "amount": SaleorMoney {
          "amount": 10,
          "currency": "USD",
        },
        "externalUrl": "https://dashboard.stripe.com/refunds/re_TEST_TEST_TEST",
        "message": "Refund failed",
        "pspReference": "re_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": null,
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "REFUND_FAILURE",
      }
    `,
    );
  });

  it("Reports REFUND_REQUEST transaction event when refund has status: pending", async () => {
    const event = getMockedChargeRefundUpdatedEvent({
      status: "pending",
    });

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    mockTransactionRecorder.transactions = {
      [mockedStripePaymentIntentId]: new RecordedTransaction({
        saleorTransactionId: mockedSaleorTransactionId,
        stripePaymentIntentId: mockedStripePaymentIntentId,
        saleorTransactionFlow: createSaleorTransactionFlow("CHARGE"),
        resolvedTransactionFlow: createResolvedTransactionFlow("CHARGE"),
        selectedPaymentMethod: "card",
        saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
      }),
    };

    mockEventReporter.reportTransactionEvent.mockImplementationOnce(async () => {
      const data: TransactionEventReportResultResult = {
        createdEventId: "TEST_EVENT_ID",
      };

      return ok(data);
    });

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      StripeWebhookSuccessResponse {
        "message": "Ok",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();

    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls[0][0],
    ).toMatchInlineSnapshot(
      {
        time: expect.toSatisfy(
          (d) => new Date(d).getTime() === new Date(event.data.object.created * 1000).getTime(),
        ),
      },
      `
      {
        "actions": [],
        "amount": SaleorMoney {
          "amount": 10,
          "currency": "USD",
        },
        "externalUrl": "https://dashboard.stripe.com/refunds/re_TEST_TEST_TEST",
        "message": "Refund is processing",
        "pspReference": "re_TEST_TEST_TEST",
        "saleorPaymentMethodDetailsInput": null,
        "time": toSatisfy<[Function anonymous]>,
        "transactionId": "mocked-transaction-id",
        "type": "REFUND_REQUEST",
      }
    `,
    );
  });
});

describe("StripeWebhookUseCase - handling events without metadata created by Saleor", () => {
  beforeEach(() => {
    mockApl.get.mockImplementation(async () => mockAuthData);
    mockTransactionRecorder.reset();

    instance = new StripeWebhookUseCase({
      apl: mockApl,
      appConfigRepo: mockedAppConfigRepo,
      webhookEventVerifyFactory: () => eventVerify,
      transactionEventReporterFactory() {
        return mockEventReporter;
      },
      problemReporterFactory: () => new StripeProblemReporter({} as never),
      transactionRecorder: mockTransactionRecorder,
      webhookManager: new StripeWebhookManager(),
      stripePaymentIntentsApiFactory,
    });
  });

  it("Acknowledges with 200 a payment_intent.succeeded event without Saleor metadata", async () => {
    const event = getMockedPaymentIntentSucceededEvent();

    event.data.object.metadata = {};

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      ObjectCreatedOutsideOfSaleorResponse {
        "message": "Object created outside of Saleor is not processable",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).not.toHaveBeenCalled();
  });

  it("Acknowledges with 200 a charge.refund.updated event without Saleor metadata", async () => {
    const event = getMockedChargeRefundUpdatedEvent();

    event.data.object.metadata = {};

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    const result = await instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      ObjectCreatedOutsideOfSaleorResponse {
        "message": "Object created outside of Saleor is not processable",
        "statusCode": 200,
      }
    `);

    expect(mockEventReporter.reportTransactionEvent).not.toHaveBeenCalled();
  });
});

describe("StripeWebhookUseCase - Saleor's answer to a report that conflicts or repeats", () => {
  const record = (resolvedFlow: "AUTHORIZATION" | "CHARGE", pi = mockedStripePaymentIntentId) =>
    new RecordedTransaction({
      saleorTransactionId: mockedSaleorTransactionId,
      stripePaymentIntentId: pi,
      saleorTransactionFlow: createSaleorTransactionFlow(resolvedFlow),
      resolvedTransactionFlow: createResolvedTransactionFlow(resolvedFlow),
      selectedPaymentMethod: "card",
      saleorSchemaVersion: mockedSaleorSchemaVersionSupportingPaymentMethodDetails,
    });
  const execute = () =>
    instance.execute({
      rawBody: "TEST BODY",
      signatureHeader: "SIGNATURE",
      webhookParams: webhookParams,
    });

  beforeEach(() => {
    mockApl.get.mockImplementation(async () => mockAuthData);
    mockTransactionRecorder.reset();
    mockEventReporter.reportTransactionEvent.mockReset();
    eventVerify.verifyEvent.mockReset();
    loggerMock.error.mockClear();
    loggerMock.info.mockClear();
    vi.spyOn(mockedStripePaymentIntentsApi, "getPaymentIntent").mockImplementation(async () =>
      ok({ id: mockedStripePaymentIntentId, payment_method: mockedStripeCardPaymentMethod }),
    );

    instance = new StripeWebhookUseCase({
      apl: mockApl,
      appConfigRepo: mockedAppConfigRepo,
      webhookEventVerifyFactory: () => eventVerify,
      transactionEventReporterFactory() {
        return mockEventReporter;
      },
      problemReporterFactory: () => new StripeProblemReporter({} as never),
      transactionRecorder: mockTransactionRecorder,
      webhookManager: new StripeWebhookManager(),
      stripePaymentIntentsApiFactory,
    });
  });

  it("answers 200 and logs an authorization conflict when Saleor already has another authorization", async () => {
    const event = getMockedPaymentIntentAmountCapturableUpdatedEvent();
    const piId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));
    mockTransactionRecorder.transactions = { [piId]: record("AUTHORIZATION", piId) };
    mockEventReporter.reportTransactionEvent.mockImplementation(async () =>
      err(
        new TransactionEventReporterErrors.AuthorizationConflictError(
          "Saleor already has a transaction event of this type",
        ),
      ),
    );

    const result = await execute();

    expect(result._unsafeUnwrap()).toBeInstanceOf(StripeWebhookSuccessResponse);
    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();
    // Nothing adjusts the authorization by itself.
    expect(
      vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls.map(([report]) => report.type),
    ).toStrictEqual(["AUTHORIZATION_SUCCESS"]);
    expect(loggerMock.error).toHaveBeenCalledTimes(1);
    expect(loggerMock.error).toHaveBeenCalledWith(
      "Saleor refused a second authorization for the transaction",
      expect.objectContaining({
        saleorTransactionId: mockedSaleorTransactionId,
        pspReference: piId,
        stripeEventId: event.id,
        stripeEventType: "payment_intent.amount_capturable_updated",
        result: "AUTHORIZATION_SUCCESS",
        amount: 10,
      }),
    );
    expect(loggerMock.info).not.toHaveBeenCalledWith(
      "Transaction event already reported",
      expect.anything(),
    );
  });

  it("still answers 500 for a report Saleor failed to take", async () => {
    const event = getMockedPaymentIntentAmountCapturableUpdatedEvent();
    const piId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));
    mockTransactionRecorder.transactions = { [piId]: record("AUTHORIZATION", piId) };
    mockEventReporter.reportTransactionEvent.mockImplementation(async () =>
      err(new TransactionEventReporterErrors.UnhandledError("boom")),
    );

    expect((await execute())._unsafeUnwrapErr()).toBeInstanceOf(StripeWebhookSeverErrorResponse);
  });

  it("answers 200 and logs 'already reported' for a repeat Saleor recognises", async () => {
    const event = getMockedPaymentIntentAmountCapturableUpdatedEvent();
    const piId = createStripePaymentIntentId(event.data.object.id);

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));
    mockTransactionRecorder.transactions = { [piId]: record("AUTHORIZATION", piId) };
    mockEventReporter.reportTransactionEvent.mockImplementation(async () =>
      err(new TransactionEventReporterErrors.AlreadyReportedError("Event already reported")),
    );

    expect((await execute())._unsafeUnwrap()).toBeInstanceOf(StripeWebhookSuccessResponse);
    expect(loggerMock.info).toHaveBeenCalledWith(
      "Transaction event already reported",
      expect.anything(),
    );
    expect(loggerMock.error).not.toHaveBeenCalled();
  });

  it("reports a verified refund.updated for a refund of this installation once", async () => {
    const event = getMockedRefundUpdatedEvent();

    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));
    mockTransactionRecorder.transactions = {
      [mockedStripePaymentIntentId]: record("CHARGE"),
    };
    mockEventReporter.reportTransactionEvent.mockImplementation(async () =>
      ok({ createdEventId: "TEST_EVENT_ID" }),
    );

    expect((await execute())._unsafeUnwrap()).toBeInstanceOf(StripeWebhookSuccessResponse);
    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledOnce();
    expect(mockEventReporter.reportTransactionEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "REFUND_SUCCESS",
        pspReference: event.data.object.id,
        transactionId: mockedSaleorTransactionId,
      }),
    );
  });

  it("answers 200 both times when a refund is delivered as charge.refund.updated and refund.updated", async () => {
    const first = getMockedChargeRefundUpdatedEvent();
    const second = getMockedRefundUpdatedEvent();

    eventVerify.verifyEvent
      .mockImplementationOnce(() => ok(first))
      .mockImplementationOnce(() => ok(second));
    mockTransactionRecorder.transactions = {
      [mockedStripePaymentIntentId]: record("CHARGE"),
    };
    mockEventReporter.reportTransactionEvent
      .mockImplementationOnce(async () => ok({ createdEventId: "TEST_EVENT_ID" }))
      .mockImplementationOnce(async () =>
        err(new TransactionEventReporterErrors.AlreadyReportedError("Event already reported")),
      );

    expect((await execute())._unsafeUnwrap()).toBeInstanceOf(StripeWebhookSuccessResponse);
    expect((await execute())._unsafeUnwrap()).toBeInstanceOf(StripeWebhookSuccessResponse);

    // The same report twice: Saleor's duplicate check absorbs the second.
    const [[one], [two]] = vi.mocked(mockEventReporter.reportTransactionEvent).mock.calls;

    expect(two).toStrictEqual(one);
    expect(loggerMock.info).toHaveBeenCalledWith(
      "Transaction event already reported",
      expect.anything(),
    );
    expect(loggerMock.error).not.toHaveBeenCalled();
  });

  it("answers 200 to a refund.updated without Saleor metadata, as to charge.refund.updated", async () => {
    const event = getMockedRefundUpdatedEvent();

    event.data.object.metadata = {};
    eventVerify.verifyEvent.mockImplementationOnce(() => ok(event));

    expect((await execute())._unsafeUnwrap()).toMatchObject({ statusCode: 200 });
    expect(mockEventReporter.reportTransactionEvent).not.toHaveBeenCalled();
  });
});
