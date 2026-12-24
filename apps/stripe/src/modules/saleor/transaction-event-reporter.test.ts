import { beforeEach, describe, expect, it, vi } from "vitest";

import { mockedSaleorTransactionId } from "@/__tests__/mocks/constants";
import { mockedGraphqlClient } from "@/__tests__/mocks/graphql-client";
import { mockedStripePaymentIntentId } from "@/__tests__/mocks/mocked-stripe-payment-intent-id";
import { type TransactionEventReportErrorCode } from "@/generated/graphql";
import { SaleorMoney } from "@/modules/saleor/saleor-money";
import {
  TransactionEventReporter,
  TransactionEventReporterErrors,
} from "@/modules/saleor/transaction-event-reporter";
import { generatePaymentIntentStripeDashboardUrl } from "@/modules/stripe/generate-stripe-dashboard-urls";

const mocks = vi.hoisted(() => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/logger", () => ({ createLogger: () => mocks.logger }));

describe("TransactionEventReporter", () => {
  beforeEach(() => {
    Object.values(mocks.logger).forEach((mock) => mock.mockClear());
  });

  const instance = new TransactionEventReporter({
    graphqlClient: mockedGraphqlClient,
  });

  const report = () =>
    instance.reportTransactionEvent({
      time: new Date().toISOString(),
      message: "Test message",
      type: "AUTHORIZATION_ADJUSTMENT",
      amount: SaleorMoney.createFromStripe({
        amount: 10_12,
        currency: "USD",
      })._unsafeUnwrap(),
      pspReference: mockedStripePaymentIntentId,
      transactionId: mockedSaleorTransactionId,
      actions: [],
      externalUrl: generatePaymentIntentStripeDashboardUrl(mockedStripePaymentIntentId, "LIVE"),
      saleorPaymentMethodDetailsInput: null,
    });

  // Saleor 3.23.26 answers a refused report with `errors` and a null `transactionEvent`.
  const answer = (transactionEventReport: Record<string, unknown>) =>
    // @ts-expect-error - patching only subset
    vi.spyOn(mockedGraphqlClient, "mutation").mockImplementationOnce(async () => ({
      data: { transactionEventReport },
    }));

  it("Returns AuthorizationConflictError, not AlreadyReportedError, if graphql error points ALREADY_EXISTS", async () => {
    answer({
      alreadyProcessed: false,
      transactionEvent: null,
      errors: [
        {
          code: "ALREADY_EXISTS",
          field: "type",
          message: "Transaction with this pspReference already exists",
        },
      ],
    });

    const error = (await report())._unsafeUnwrapErr();

    expect(error).toBeInstanceOf(TransactionEventReporterErrors.AuthorizationConflictError);
    expect(error).not.toBeInstanceOf(TransactionEventReporterErrors.AlreadyReportedError);
  });

  it("Returns AlreadyReportedError if data contains alreadyProcessed: true", async () => {
    answer({ alreadyProcessed: true, transactionEvent: { id: "asd" }, errors: [] });

    const error = (await report())._unsafeUnwrapErr();

    expect(error).toBeInstanceOf(TransactionEventReporterErrors.AlreadyReportedError);
    expect(error).toMatchInlineSnapshot(
      `[TransactionEventReporter.AlreadyReportedError: Event already reported: asd]`,
    );
  });

  it("Returns UnhandledError for INCORRECT_DETAILS", async () => {
    answer({
      transactionEvent: null,
      errors: [{ code: "INCORRECT_DETAILS", field: "paymentMethodDetails", message: "Wrong" }],
    });

    expect((await report())._unsafeUnwrapErr()).toBeInstanceOf(
      TransactionEventReporterErrors.UnhandledError,
    );
  });

  it("Returns UnhandledError when there are no errors and no transactionEvent", async () => {
    answer({ alreadyProcessed: false, transactionEvent: null, errors: [] });

    expect((await report())._unsafeUnwrapErr()).toBeInstanceOf(
      TransactionEventReporterErrors.UnhandledError,
    );
  });

  const unconfirmedEvents = [{}, { id: "" }, { id: "   " }, { id: null }, { id: 5 }];

  it.each(unconfirmedEvents)(
    "Returns UnhandledError when Saleor answers without an event id (%o)",
    async (transactionEvent) => {
      answer({ alreadyProcessed: false, transactionEvent, errors: [] });

      expect((await report())._unsafeUnwrapErr()).toBeInstanceOf(
        TransactionEventReporterErrors.UnhandledError,
      );
    },
  );

  it.each(unconfirmedEvents)(
    "Returns UnhandledError, not AlreadyReportedError, for alreadyProcessed without an event id (%o)",
    async (transactionEvent) => {
      answer({ alreadyProcessed: true, transactionEvent, errors: [] });

      const error = (await report())._unsafeUnwrapErr();

      expect(error).toBeInstanceOf(TransactionEventReporterErrors.UnhandledError);
      expect(error).not.toBeInstanceOf(TransactionEventReporterErrors.AlreadyReportedError);
    },
  );

  it("Returns UnhandledError for an error code it doesn't know, even with an event", async () => {
    answer({
      alreadyProcessed: false,
      transactionEvent: { id: "ev_1" },
      errors: [
        { code: "SOMETHING_NEW" as TransactionEventReportErrorCode, field: null, message: "x" },
      ],
    });

    expect((await report())._unsafeUnwrapErr()).toBeInstanceOf(
      TransactionEventReporterErrors.UnhandledError,
    );
  });

  it("Returns ServerError when the request itself failed", async () => {
    // @ts-expect-error - patching only subset
    vi.spyOn(mockedGraphqlClient, "mutation").mockImplementationOnce(async () => ({
      error: new Error("[Network] fetch failed"),
    }));

    expect((await report())._unsafeUnwrapErr()).toBeInstanceOf(
      TransactionEventReporterErrors.ServerError,
    );
  });

  it("handles the first of several errors and logs every code", async () => {
    answer({
      transactionEvent: null,
      errors: [
        { code: "GRAPHQL_ERROR", field: null, message: "boom" },
        { code: "ALREADY_EXISTS", field: "type", message: "exists" },
      ],
    });

    const error = (await report())._unsafeUnwrapErr();

    expect(error).toBeInstanceOf(TransactionEventReporterErrors.GraphqlError);
    expect(error).not.toBeInstanceOf(TransactionEventReporterErrors.AuthorizationConflictError);
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("more than one"),
      expect.objectContaining({ codes: ["GRAPHQL_ERROR", "ALREADY_EXISTS"] }),
    );
  });

  it("returns event id in case of success", async () => {
    // @ts-expect-error - patching only subset
    vi.spyOn(mockedGraphqlClient, "mutation").mockImplementationOnce(async () => ({
      data: {
        transactionEventReport: {
          alreadyProcessed: false,
          transactionEvent: {
            id: "asd",
          },
        },
      },
    }));

    const result = await instance.reportTransactionEvent({
      time: new Date().toISOString(),
      message: "Test message",
      type: "AUTHORIZATION_ADJUSTMENT",
      amount: SaleorMoney.createFromStripe({
        amount: 10_12,
        currency: "USD",
      })._unsafeUnwrap(),
      pspReference: mockedStripePaymentIntentId,
      transactionId: mockedSaleorTransactionId,
      actions: [],
      externalUrl: generatePaymentIntentStripeDashboardUrl(mockedStripePaymentIntentId, "LIVE"),
      saleorPaymentMethodDetailsInput: null,
    });

    expect(result._unsafeUnwrap()).toMatchInlineSnapshot(`
      {
        "createdEventId": "asd",
      }
    `);
  });
});
