import { err, ok } from "neverthrow";
import type Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";

import { mockedStripePaymentIntentId } from "@/__tests__/mocks/mocked-stripe-payment-intent-id";
import { getMockedPaymentIntentSucceededEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-succeeded";
import {
  type ITransactionEventReporter,
  TransactionEventReporterErrors,
} from "@/modules/saleor/transaction-event-reporter";

import {
  ReleasedAuthorizationBackfill,
  type SaleorTransactionState,
} from "./released-authorization-backfill";

const candidate = { paymentIntentId: mockedStripePaymentIntentId, saleorTransactionId: "txn-1" };
const now = new Date("2026-12-08T12:00:00.000Z");

const paymentIntent = (overrides: Partial<Stripe.PaymentIntent>): Stripe.PaymentIntent => ({
  ...getMockedPaymentIntentSucceededEvent().data.object,
  currency: "usd",
  ...overrides,
});

/** OPIE's shape: authorized 17.78, captured 17.03 after picking; Stripe released 0.75. */
const capturedBelow = paymentIntent({ status: "succeeded", amount: 1778, amount_received: 1703 });

const saleorTransaction = (
  authorized: number,
  events: SaleorTransactionState["events"] = [],
): SaleorTransactionState => ({ authorized: { amount: authorized, currency: "USD" }, events });

const setUp = ({
  transaction,
  stripe,
  report = ok({ createdEventId: "event-1" }),
}: {
  transaction: SaleorTransactionState | null;
  stripe: Stripe.PaymentIntent | null;
  report?: Awaited<ReturnType<ITransactionEventReporter["reportTransactionEvent"]>>;
}) => {
  const reporter = { reportTransactionEvent: vi.fn(async () => report) };
  const getPaymentIntent = vi.fn(async () => stripe);
  const backfill = new ReleasedAuthorizationBackfill({
    getSaleorTransaction: async () => transaction,
    getPaymentIntent,
    reporter,
    now: () => now,
  });

  return { backfill, reporter, getPaymentIntent };
};

describe("ReleasedAuthorizationBackfill", () => {
  it("reports what Stripe released after a capture below the authorization, as the webhook now does", async () => {
    const { backfill, reporter } = setUp({
      transaction: saleorTransaction(0.75),
      stripe: capturedBelow,
    });

    const result = await backfill.repair(candidate, { apply: true });

    expect(result).toStrictEqual({
      ...candidate,
      outcome: "reported",
      stripeStatus: "succeeded",
      saleorAuthorized: 0.75,
      released: 0.75,
    });
    expect(reporter.reportTransactionEvent).toHaveBeenCalledOnce();

    const [input] = reporter.reportTransactionEvent.mock.calls[0] as unknown as [
      Parameters<ITransactionEventReporter["reportTransactionEvent"]>[0],
    ];

    expect(input).toMatchObject({
      transactionId: "txn-1",
      type: "CANCEL_SUCCESS",
      pspReference: mockedStripePaymentIntentId,
      time: now.toISOString(),
      // The captured part stays refundable: the report leaves the capture's actions alone.
      actions: null,
      saleorPaymentMethodDetailsInput: null,
    });
    expect(input.amount.amount).toBe(0.75);
    expect(input.amount.currency).toBe("USD");
  });

  it("reports the whole PaymentIntent for one Stripe cancelled that Saleor never heard about", async () => {
    const { backfill, reporter } = setUp({
      transaction: saleorTransaction(12.5),
      stripe: paymentIntent({ status: "canceled", amount: 1250, amount_received: 0 }),
    });

    const result = await backfill.repair(candidate, { apply: true });

    expect(result.outcome).toBe("reported");
    expect(reporter.reportTransactionEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "CANCEL_SUCCESS", actions: [] }),
    );
  });

  it("changes nothing on a dry run", async () => {
    const { backfill, reporter } = setUp({
      transaction: saleorTransaction(0.75),
      stripe: capturedBelow,
    });

    const result = await backfill.repair(candidate, { apply: false });

    expect(result).toMatchObject({ outcome: "would_report", released: 0.75 });
    expect(reporter.reportTransactionEvent).not.toHaveBeenCalled();
  });

  it("does nothing on a second run, once Saleor shows nothing authorized", async () => {
    const { backfill, reporter, getPaymentIntent } = setUp({
      transaction: saleorTransaction(0),
      stripe: capturedBelow,
    });

    const result = await backfill.repair(candidate, { apply: true });

    expect(result.outcome).toBe("nothing_authorized");
    expect(getPaymentIntent).not.toHaveBeenCalled();
    expect(reporter.reportTransactionEvent).not.toHaveBeenCalled();
  });

  it.each([
    [
      "awaiting capture",
      paymentIntent({ status: "requires_capture", amount: 1778, amount_received: 0 }),
    ],
    ["processing", paymentIntent({ status: "processing", amount: 1778, amount_received: 0 })],
    [
      "awaiting the customer",
      paymentIntent({ status: "requires_action", amount: 1778, amount_received: 0 }),
    ],
  ])("leaves alone an authorization Stripe could still capture (%s)", async (_name, stripe) => {
    const { backfill, reporter } = setUp({ transaction: saleorTransaction(17.78), stripe });

    const result = await backfill.repair(candidate, { apply: true });

    expect(result.outcome).toBe("live");
    expect(reporter.reportTransactionEvent).not.toHaveBeenCalled();
  });

  it.each([
    ["Saleor shows more than Stripe released", saleorTransaction(17.78), capturedBelow],
    ["Saleor shows less than Stripe released", saleorTransaction(0.5), capturedBelow],
    [
      "Stripe captured it all",
      saleorTransaction(0.75),
      paymentIntent({ status: "succeeded", amount: 1778, amount_received: 1778 }),
    ],
    [
      "the currencies differ",
      { authorized: { amount: 0.75, currency: "EUR" }, events: [] },
      capturedBelow,
    ],
  ])("leaves the transaction for a person when %s", async (_name, transaction, stripe) => {
    const { backfill, reporter } = setUp({ transaction, stripe });

    const result = await backfill.repair(candidate, { apply: true });

    expect(result.outcome).toBe("mismatch");
    expect(reporter.reportTransactionEvent).not.toHaveBeenCalled();
  });

  it("leaves the transaction for a person when Saleor already has a release for this PaymentIntent", async () => {
    const { backfill, reporter } = setUp({
      transaction: saleorTransaction(0.75, [
        { type: "CANCEL_SUCCESS", pspReference: mockedStripePaymentIntentId, amount: 0.75 },
        { type: "CANCEL_FAILURE", pspReference: mockedStripePaymentIntentId, amount: 0.75 },
      ]),
      stripe: capturedBelow,
    });

    const result = await backfill.repair(candidate, { apply: true });

    expect(result.outcome).toBe("conflict");
    expect(reporter.reportTransactionEvent).not.toHaveBeenCalled();
  });

  it("is not stopped by another PaymentIntent's release on the same transaction", async () => {
    const { backfill } = setUp({
      transaction: saleorTransaction(0.75, [
        { type: "CANCEL_SUCCESS", pspReference: "pi_another", amount: 3 },
        { type: "CHARGE_SUCCESS", pspReference: mockedStripePaymentIntentId, amount: 17.03 },
      ]),
      stripe: capturedBelow,
    });

    expect((await backfill.repair(candidate, { apply: false })).outcome).toBe("would_report");
  });

  it.each([
    { where: "Saleor", transaction: null, stripe: capturedBelow, outcome: "missing_in_saleor" },
    {
      where: "Stripe",
      transaction: saleorTransaction(0.75),
      stripe: null,
      outcome: "missing_in_stripe",
    },
  ] as const)(
    "reports a transaction missing in $where",
    async ({ transaction, stripe, outcome }) => {
      const { backfill, reporter } = setUp({ transaction, stripe });

      expect((await backfill.repair(candidate, { apply: true })).outcome).toBe(outcome);
      expect(reporter.reportTransactionEvent).not.toHaveBeenCalled();
    },
  );

  it("counts an event Saleor already had as done", async () => {
    const { backfill } = setUp({
      transaction: saleorTransaction(0.75),
      stripe: capturedBelow,
      report: err(new TransactionEventReporterErrors.AlreadyReportedError("already")),
    });

    expect((await backfill.repair(candidate, { apply: true })).outcome).toBe("already_reported");
  });

  it("reports a Saleor refusal as failed, with its message", async () => {
    const { backfill } = setUp({
      transaction: saleorTransaction(0.75),
      stripe: capturedBelow,
      report: err(new TransactionEventReporterErrors.GraphqlError("INCORRECT_DETAILS")),
    });

    expect(await backfill.repair(candidate, { apply: true })).toMatchObject({
      outcome: "failed",
      error: "INCORRECT_DETAILS",
    });
  });
});
