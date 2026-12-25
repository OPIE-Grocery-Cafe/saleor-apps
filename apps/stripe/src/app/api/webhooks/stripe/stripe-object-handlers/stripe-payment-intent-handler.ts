import { type SaleorSchemaVersion } from "@saleor/app-sdk/types";
import { SaleorVersionCompatibilityValidator } from "@saleor/apps-shared/saleor-version-compatibility-validator";
import { err, ok, type Result } from "neverthrow";
import type Stripe from "stripe";

import { BaseError } from "@/lib/errors";
import { createLogger } from "@/lib/logger";
import { resolveReleasedAuthorizationFromStripePaymentIntent } from "@/modules/saleor/resolve-released-authorization-from-stripe-payment-intent";
import { resolveSaleorMoneyFromStripePaymentIntent } from "@/modules/saleor/resolve-saleor-money-from-stripe-payment-intent";
import { type SaleorApiUrl } from "@/modules/saleor/saleor-api-url";
import { type SaleorMoney } from "@/modules/saleor/saleor-money";
import { SaleorPaymentMethodDetails } from "@/modules/saleor/saleor-payment-method-details";
import { generatePaymentIntentStripeDashboardUrl } from "@/modules/stripe/generate-stripe-dashboard-urls";
import { type StripeEnv } from "@/modules/stripe/stripe-env";
import {
  createStripePaymentIntentId,
  type StripePaymentIntentId,
} from "@/modules/stripe/stripe-payment-intent-id";
import { createStripePaymentIntentStatus } from "@/modules/stripe/stripe-payment-intent-status";
import { createTimestampFromStripeEvent } from "@/modules/stripe/stripe-timestamps";
import { type IStripePaymentIntentsApi } from "@/modules/stripe/types";
import {
  AuthorizationReleasedResult,
  CancelSuccessResult,
} from "@/modules/transaction-result/cancel-result";
import {
  AuthorizationFailureResult,
  ChargeFailureResult,
  type PaymentFailureDetail,
  sanitizePaymentFailureDetail,
} from "@/modules/transaction-result/failure-result";
import { mapPaymentIntentStatusToTransactionResult } from "@/modules/transaction-result/map-payment-intent-status-to-transaction-result";
import {
  type TransactionRecorderError,
  type TransactionRecorderRepo,
} from "@/modules/transactions-recording/repositories/transaction-recorder-repo";

import { TransactionEventReportVariablesResolver } from "../transaction-event-report-variables-resolver";

export type StripePaymentIntentHandlerSupportedEvents =
  | Stripe.PaymentIntentSucceededEvent
  | Stripe.PaymentIntentProcessingEvent
  | Stripe.PaymentIntentRequiresActionEvent
  | Stripe.PaymentIntentAmountCapturableUpdatedEvent
  | Stripe.PaymentIntentPaymentFailedEvent
  | Stripe.PaymentIntentCanceledEvent;

type PossibleErrors =
  | InstanceType<
      | typeof SaleorMoney.ValidationError
      | typeof StripePaymentIntentHandler.NotSupportedEventError
      | typeof StripePaymentIntentHandler.MalformedEventError
    >
  | TransactionRecorderError;

/*
 * Saleor versions that take payment method details in the Transaction API: 3.22, which introduced the
 * `paymentMethodDetails` field, and every later version. A semver range, so a bare "3.22" would match
 * 3.22.x only and leave cards without details on 3.23 and later.
 * See: https://github.com/saleor/saleor/releases/tag/3.22.0
 */
const PAYMENT_METHOD_DETAILS_SALEOR_VERSIONS = ">=3.22";

export class StripePaymentIntentHandler {
  static NotSupportedEventError = BaseError.subclass("NotSupportedEventError", {
    props: {
      _internalName: "StripePaymentIntentHandler.NotSupportedEventError" as const,
    },
  });

  static MalformedEventError = BaseError.subclass("MalformedEventError", {
    props: {
      _internalName: "StripePaymentIntentHandler.MalformedEventError" as const,
    },
  });

  logger = createLogger("StripePaymentIntentHandler");

  private prepareTransactionEventReportParams(event: StripePaymentIntentHandlerSupportedEvents) {
    const timestamp = createTimestampFromStripeEvent(event);

    const paymentIntentStatus = createStripePaymentIntentStatus(event.data.object.status);

    const saleorMoneyResult = resolveSaleorMoneyFromStripePaymentIntent(event.data.object);

    if (saleorMoneyResult.isErr()) {
      return err(saleorMoneyResult.error);
    }

    return ok({
      saleorMoney: saleorMoneyResult.value,
      paymentIntentStatus,
      timestamp,
    });
  }

  private checkIfEventIsSupported(
    event: Stripe.Event,
  ): event is StripePaymentIntentHandlerSupportedEvents {
    return (
      event.type === "payment_intent.succeeded" ||
      event.type === "payment_intent.processing" ||
      event.type === "payment_intent.requires_action" ||
      event.type === "payment_intent.amount_capturable_updated" ||
      event.type === "payment_intent.payment_failed" ||
      event.type === "payment_intent.canceled"
    );
  }

  private async resolveTransactionRecord({
    transactionRecorder,
    stripePaymentIntentId,
    appId,
    saleorApiUrl,
  }: {
    transactionRecorder: TransactionRecorderRepo;
    stripePaymentIntentId: StripePaymentIntentId;
    appId: string;
    saleorApiUrl: SaleorApiUrl;
  }) {
    const recordedTransactionResult =
      await transactionRecorder.getTransactionByStripePaymentIntentId(
        {
          appId,
          saleorApiUrl,
        },
        stripePaymentIntentId,
      );

    if (recordedTransactionResult.isErr()) {
      return err(recordedTransactionResult.error);
    }

    return ok(recordedTransactionResult.value);
  }

  private checkIfSaleorSupportsPaymentMethodDetails(
    saleorSchemaVersion: SaleorSchemaVersion,
  ): boolean {
    const validator = new SaleorVersionCompatibilityValidator(
      PAYMENT_METHOD_DETAILS_SALEOR_VERSIONS,
    );

    return validator.isSaleorCompatible(saleorSchemaVersion);
  }

  private async getPaymentMethodDetails(
    stripePaymentIntentsApi: IStripePaymentIntentsApi,
    paymentIntentId: StripePaymentIntentId,
  ): Promise<SaleorPaymentMethodDetails | null> {
    const getPaymentIntentResult = await stripePaymentIntentsApi.getPaymentIntent({
      id: paymentIntentId,
    });

    if (getPaymentIntentResult.isErr()) {
      this.logger.warn(
        "Failed to fetch payment intent details - falling back to null as payment method details",
        {
          error: getPaymentIntentResult.error,
        },
      );

      return null;
    }

    // Another PaymentIntent's card never describes this payment.
    if (getPaymentIntentResult.value.id !== paymentIntentId) {
      this.logger.warn(
        "Stripe returned a different PaymentIntent - falling back to null as payment method details",
      );

      return null;
    }

    const paymentMethodDetailsResult = SaleorPaymentMethodDetails.createFromStripe(
      getPaymentIntentResult.value.payment_method,
    );

    if (paymentMethodDetailsResult.isErr()) {
      this.logger.warn(
        "Failed to create payment method details from Stripe payment method - falling back to null",
        { error: paymentMethodDetailsResult.error },
      );

      return null;
    }

    return paymentMethodDetailsResult.value;
  }

  private resolvePaymentFailureDetail(paymentIntent: Stripe.PaymentIntent): PaymentFailureDetail {
    const lastPaymentError = paymentIntent.last_payment_error;

    return {
      type: lastPaymentError?.type,
      code: lastPaymentError?.code,
      declineCode: lastPaymentError?.decline_code,
      paymentMethodType: lastPaymentError?.payment_method?.type,
      wallet: lastPaymentError?.payment_method?.card?.wallet?.type,
    };
  }

  async processPaymentIntentEvent({
    event,
    stripeEnv,
    transactionRecorder,
    appId,
    saleorApiUrl,
    stripePaymentIntentsApi,
  }: {
    event: Stripe.Event;
    stripeEnv: StripeEnv;
    transactionRecorder: TransactionRecorderRepo;
    appId: string;
    saleorApiUrl: SaleorApiUrl;
    stripePaymentIntentsApi: IStripePaymentIntentsApi;
  }): Promise<Result<TransactionEventReportVariablesResolver[], PossibleErrors>> {
    if (!this.checkIfEventIsSupported(event)) {
      return err(new StripePaymentIntentHandler.NotSupportedEventError("Unsupported event type"));
    }

    const stripePaymentIntentId = createStripePaymentIntentId(event.data.object.id);

    const recordedTransactionResult = await this.resolveTransactionRecord({
      transactionRecorder,
      stripePaymentIntentId,
      appId,
      saleorApiUrl,
    });

    if (recordedTransactionResult.isErr()) {
      return err(recordedTransactionResult.error);
    }

    const { resolvedTransactionFlow, saleorTransactionId, saleorSchemaVersion } =
      recordedTransactionResult.value;

    const paramsResult = this.prepareTransactionEventReportParams(event);

    if (paramsResult.isErr()) {
      return err(paramsResult.error);
    }

    const { saleorMoney, paymentIntentStatus, timestamp } = paramsResult.value;

    const statusResult = await transactionRecorder.recordStatus(
      { appId, saleorApiUrl },
      { id: stripePaymentIntentId, status: event.data.object.status, eventAt: timestamp },
    );

    if (statusResult.isErr()) {
      this.logger.error("Failed to persist Stripe PaymentIntent status", {
        error: statusResult.error,
        paymentIntentId: stripePaymentIntentId,
        stripeEventId: event.id,
      });

      return err(statusResult.error);
    }

    if (statusResult.value === "stale") {
      this.logger.info("Ignored stale Stripe PaymentIntent status event", {
        paymentIntentId: stripePaymentIntentId,
        stripeEventId: event.id,
      });
    }

    const externalUrl = generatePaymentIntentStripeDashboardUrl(stripePaymentIntentId, stripeEnv);

    const paymentMethodDetails = this.checkIfSaleorSupportsPaymentMethodDetails(saleorSchemaVersion)
      ? await this.getPaymentMethodDetails(stripePaymentIntentsApi, stripePaymentIntentId)
      : null;

    switch (event.type) {
      case "payment_intent.succeeded": {
        const charge = new TransactionEventReportVariablesResolver({
          saleorMoney,
          transactionResult: mapPaymentIntentStatusToTransactionResult(
            paymentIntentStatus,
            resolvedTransactionFlow,
          ),
          timestamp,
          saleorTransactionId,
          stripeObjectId: stripePaymentIntentId,
          externalUrl,
          paymentMethodDetails,
        });
        const releasedResult = resolveReleasedAuthorizationFromStripePaymentIntent(
          event.data.object,
        );

        if (releasedResult.isErr()) {
          return err(releasedResult.error);
        }

        if (!releasedResult.value) {
          return ok([charge]);
        }

        /*
         * Reported after the charge, so Saleor's authorized amount loses the captured part first
         * and then what Stripe released (OPI-415).
         */
        return ok([
          charge,
          new TransactionEventReportVariablesResolver({
            saleorMoney: releasedResult.value,
            transactionResult: new AuthorizationReleasedResult(),
            timestamp,
            saleorTransactionId,
            stripeObjectId: stripePaymentIntentId,
            externalUrl,
            paymentMethodDetails: null,
          }),
        ]);
      }

      case "payment_intent.processing":
      case "payment_intent.requires_action":
      case "payment_intent.amount_capturable_updated": {
        return ok([
          new TransactionEventReportVariablesResolver({
            saleorMoney,
            transactionResult: mapPaymentIntentStatusToTransactionResult(
              paymentIntentStatus,
              resolvedTransactionFlow,
            ),
            timestamp,
            saleorTransactionId,
            stripeObjectId: stripePaymentIntentId,
            externalUrl,
            paymentMethodDetails,
          }),
        ]);
      }

      case "payment_intent.payment_failed": {
        const failureDetail = this.resolvePaymentFailureDetail(event.data.object);

        /*
         * Only code-shaped values are logged: never the error message, card digits, billing details
         * or client secret.
         */
        this.logger.warn("Stripe PaymentIntent failed", {
          stripePaymentIntentId,
          saleorTransactionId,
          ...sanitizePaymentFailureDetail(failureDetail),
        });

        const failureResult =
          resolvedTransactionFlow === "AUTHORIZATION"
            ? new AuthorizationFailureResult(failureDetail)
            : new ChargeFailureResult(failureDetail);

        return ok([
          new TransactionEventReportVariablesResolver({
            saleorMoney,
            transactionResult: failureResult,
            timestamp,
            saleorTransactionId,
            stripeObjectId: stripePaymentIntentId,
            externalUrl,
            paymentMethodDetails,
          }),
        ]);
      }

      case "payment_intent.canceled": {
        return ok([
          new TransactionEventReportVariablesResolver({
            transactionResult: new CancelSuccessResult(),
            saleorMoney,
            timestamp,
            saleorTransactionId,
            stripeObjectId: stripePaymentIntentId,
            externalUrl,
            paymentMethodDetails,
          }),
        ]);
      }
    }
  }
}
