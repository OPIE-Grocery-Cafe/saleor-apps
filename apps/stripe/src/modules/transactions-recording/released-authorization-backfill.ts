import type Stripe from "stripe";

import { resolveReleasedAuthorizationFromStripePaymentIntent } from "@/modules/saleor/resolve-released-authorization-from-stripe-payment-intent";
import { resolveSaleorMoneyFromStripePaymentIntent } from "@/modules/saleor/resolve-saleor-money-from-stripe-payment-intent";
import { type SaleorMoney } from "@/modules/saleor/saleor-money";
import {
  type ITransactionEventReporter,
  TransactionEventReporterErrors,
} from "@/modules/saleor/transaction-event-reporter";
import { generatePaymentIntentStripeDashboardUrl } from "@/modules/stripe/generate-stripe-dashboard-urls";
import { createStripePaymentIntentId } from "@/modules/stripe/stripe-payment-intent-id";
import {
  AuthorizationReleasedResult,
  CancelSuccessResult,
} from "@/modules/transaction-result/cancel-result";

/**
 * One-off repair for OPI-415: Saleor transactions whose authorized amount Stripe can no longer
 * capture, because the app never reported it.
 *
 * - A PaymentIntent captured below its authorization (`succeeded`): Stripe released the rest at the
 *   capture. The app now reports that from `payment_intent.succeeded`; captures made before it did
 *   still show the remainder as authorized.
 * - A PaymentIntent Stripe cancelled (`canceled`) whose `payment_intent.canceled` never reached
 *   Saleor.
 *
 * For each, it reports the event the Stripe webhook would have reported (CANCEL_SUCCESS, the
 * PaymentIntent as pspReference, the same amount), so a later redelivery is one Saleor already has.
 * It changes nothing unless Saleor's authorized amount is exactly what Stripe released, and nothing
 * at all without `apply`. A second run finds nothing authorized and reports nothing.
 */

export type ReleasedAuthorizationCandidate = {
  paymentIntentId: string;
  saleorTransactionId: string;
};

export type SaleorTransactionState = {
  authorized: { amount: number; currency: string };
  events: ReadonlyArray<{ type: string; pspReference: string | null; amount: number }>;
};

export type ReleasedAuthorizationOutcome =
  /** Saleor shows nothing authorized: nothing to repair. */
  | "nothing_authorized"
  /** Stripe could still capture it (or is still working on it): left alone. */
  | "live"
  /** Saleor's authorized amount is not what Stripe released: left for a person. */
  | "mismatch"
  /** Saleor already has a CANCEL_SUCCESS for this PaymentIntent, yet still shows an amount: left for a person. */
  | "conflict"
  | "missing_in_saleor"
  | "missing_in_stripe"
  /** Dry run: this event would be reported. */
  | "would_report"
  | "reported"
  | "already_reported"
  | "failed";

export type ReleasedAuthorizationResult = {
  outcome: ReleasedAuthorizationOutcome;
  paymentIntentId: string;
  saleorTransactionId: string;
  stripeStatus?: string;
  saleorAuthorized?: number;
  released?: number;
  error?: string;
};

export class ReleasedAuthorizationBackfill {
  private readonly getSaleorTransaction: (id: string) => Promise<SaleorTransactionState | null>;
  private readonly getPaymentIntent: (id: string) => Promise<Stripe.PaymentIntent | null>;
  private readonly reporter: ITransactionEventReporter;
  private readonly now: () => Date;

  constructor(deps: {
    /** The transaction's authorized amount and events; null when Saleor has no such transaction. */
    getSaleorTransaction: (id: string) => Promise<SaleorTransactionState | null>;
    /** The PaymentIntent from whichever configured Stripe account holds it; null when none does. */
    getPaymentIntent: (id: string) => Promise<Stripe.PaymentIntent | null>;
    reporter: ITransactionEventReporter;
    now?: () => Date;
  }) {
    this.getSaleorTransaction = deps.getSaleorTransaction;
    this.getPaymentIntent = deps.getPaymentIntent;
    this.reporter = deps.reporter;
    this.now = deps.now ?? (() => new Date());
  }

  async repair(
    candidate: ReleasedAuthorizationCandidate,
    { apply }: { apply: boolean },
  ): Promise<ReleasedAuthorizationResult> {
    const base = {
      paymentIntentId: candidate.paymentIntentId,
      saleorTransactionId: candidate.saleorTransactionId,
    };
    const transaction = await this.getSaleorTransaction(candidate.saleorTransactionId);

    if (!transaction) return { ...base, outcome: "missing_in_saleor" };
    const saleorAuthorized = transaction.authorized.amount;

    if (saleorAuthorized <= 0) return { ...base, outcome: "nothing_authorized", saleorAuthorized };
    const paymentIntent = await this.getPaymentIntent(candidate.paymentIntentId);

    if (!paymentIntent) return { ...base, outcome: "missing_in_stripe", saleorAuthorized };
    const seen = { ...base, stripeStatus: paymentIntent.status, saleorAuthorized };
    const release = this.release(paymentIntent);

    if (release === "live") return { ...seen, outcome: "live" };
    if (release instanceof Error) {
      return { ...seen, outcome: "mismatch", error: release.message };
    }
    if (
      !release ||
      release.money.currency !== transaction.authorized.currency.toUpperCase() ||
      !sameAmount(release.money.amount, saleorAuthorized)
    ) {
      return { ...seen, outcome: "mismatch", released: release?.money.amount ?? 0 };
    }
    const released = release.money.amount;
    const reportedCancel = transaction.events.some(
      (event) => event.type === "CANCEL_SUCCESS" && event.pspReference === paymentIntent.id,
    );

    /*
     * Saleor refuses a second CANCEL_SUCCESS for one pspReference with another amount (and records
     * a failed event); one with the same amount is not counted while a newer CANCEL_FAILURE stands.
     */
    if (reportedCancel) return { ...seen, outcome: "conflict", released };
    if (!apply) return { ...seen, outcome: "would_report", released };

    const pspReference = createStripePaymentIntentId(paymentIntent.id);
    const reportResult = await this.reporter.reportTransactionEvent({
      transactionId: candidate.saleorTransactionId,
      message: release.result.message,
      amount: release.money,
      pspReference,
      // Now, not the capture's time: newer than any CANCEL_FAILURE a cancel request left on it.
      time: this.now().toISOString(),
      type: release.result.result,
      actions: release.result.actions,
      externalUrl: generatePaymentIntentStripeDashboardUrl(
        pspReference,
        paymentIntent.livemode ? "LIVE" : "TEST",
      ),
      saleorPaymentMethodDetailsInput: null,
    });

    if (reportResult.isOk()) return { ...seen, outcome: "reported", released };
    if (reportResult.error instanceof TransactionEventReporterErrors.AlreadyReportedError) {
      return { ...seen, outcome: "already_reported", released };
    }

    return { ...seen, outcome: "failed", released, error: reportResult.error.message };
  }

  /**
   * What Stripe will never capture of the PaymentIntent, as the Stripe webhook reports it; "live"
   * while Stripe could still capture or is still working on it; null when Stripe released nothing.
   */
  private release(paymentIntent: Stripe.PaymentIntent): Release | "live" | Error | null {
    switch (paymentIntent.status) {
      case "succeeded":
        return resolveReleasedAuthorizationFromStripePaymentIntent(paymentIntent).match<
          Release | Error | null
        >(
          (money) => (money ? { money, result: new AuthorizationReleasedResult() } : null),
          (error) => error,
        );
      case "canceled":
        return resolveSaleorMoneyFromStripePaymentIntent(paymentIntent).match<Release | Error>(
          (money) => ({ money, result: new CancelSuccessResult() }),
          (error) => error,
        );
      default:
        return "live";
    }
  }
}

type Release = {
  money: SaleorMoney;
  result: AuthorizationReleasedResult | CancelSuccessResult;
};

/** Equal to a thousandth, the finest minor unit of any currency. */
const sameAmount = (a: number, b: number) => Math.round(a * 1000) === Math.round(b * 1000);
