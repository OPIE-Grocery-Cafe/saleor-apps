import { ObservabilityAttributes } from "@saleor/apps-otel/src/observability-attributes";
import { err, ok, type Result } from "neverthrow";
import { after } from "next/server";
import type Stripe from "stripe";

import {
  AppIsNotConfiguredResponse,
  BrokenAppResponse,
  type MalformedRequestResponse,
} from "@/app/api/webhooks/saleor/saleor-webhook-responses";
import { type TransactionCancelationRequestedEventFragment } from "@/generated/graphql";
import { appContextContainer } from "@/lib/app-context";
import { BaseError } from "@/lib/errors";
import { createLogger } from "@/lib/logger";
import { loggerContext } from "@/lib/logger-context";
import { type AppConfigRepo } from "@/modules/app-config/repositories/app-config-repo";
import { type StripeProblemReporter } from "@/modules/app-problems";
import { resolveSaleorMoneyFromStripePaymentIntent } from "@/modules/saleor/resolve-saleor-money-from-stripe-payment-intent";
import { type SaleorApiUrl } from "@/modules/saleor/saleor-api-url";
import {
  getChannelIdFromRequestedEventPayload,
  getTransactionFromRequestedEventPayload,
} from "@/modules/saleor/transaction-requested-event-helpers";
import {
  mapStripeErrorToApiError,
  type StripeApiError,
  StripeInvalidRequestError,
} from "@/modules/stripe/stripe-api-error";
import {
  createStripePaymentIntentId,
  type StripePaymentIntentId,
} from "@/modules/stripe/stripe-payment-intent-id";
import { createTimestampFromPaymentIntent } from "@/modules/stripe/stripe-timestamps";
import {
  type IStripePaymentIntentsApi,
  type IStripePaymentIntentsApiFactory,
} from "@/modules/stripe/types";
import {
  CancelFailureResult,
  CancelSuccessResult,
} from "@/modules/transaction-result/cancel-result";

import {
  TransactionCancelationRequestedUseCaseResponses,
  type TransactionCancelationRequestedUseCaseResponsesType,
} from "./use-case-response";

type UseCaseExecuteResult = Result<
  TransactionCancelationRequestedUseCaseResponsesType,
  AppIsNotConfiguredResponse | BrokenAppResponse | MalformedRequestResponse
>;

export class TransactionCancelationRequestedUseCase {
  private logger = createLogger("TransactionCancelationRequestedUseCase");
  private appConfigRepo: AppConfigRepo;
  private stripePaymentIntentsApiFactory: IStripePaymentIntentsApiFactory;

  constructor(deps: {
    appConfigRepo: AppConfigRepo;
    stripePaymentIntentsApiFactory: IStripePaymentIntentsApiFactory;
  }) {
    this.appConfigRepo = deps.appConfigRepo;
    this.stripePaymentIntentsApiFactory = deps.stripePaymentIntentsApiFactory;
  }

  async execute(args: {
    appId: string;
    saleorApiUrl: SaleorApiUrl;
    event: TransactionCancelationRequestedEventFragment;
    problemReporter: StripeProblemReporter;
  }): Promise<UseCaseExecuteResult> {
    const { appId, saleorApiUrl, event } = args;

    const transaction = getTransactionFromRequestedEventPayload(event);
    const channelId = getChannelIdFromRequestedEventPayload(event);

    loggerContext.set(ObservabilityAttributes.PSP_REFERENCE, transaction.pspReference);

    const stripeConfigForThisChannel = await this.appConfigRepo.getStripeConfig({
      channelId,
      appId,
      saleorApiUrl,
    });

    if (stripeConfigForThisChannel.isErr()) {
      this.logger.error("Failed to get configuration", {
        error: stripeConfigForThisChannel.error,
      });

      return err(
        new BrokenAppResponse(
          appContextContainer.getContextValue(),
          stripeConfigForThisChannel.error,
        ),
      );
    }

    if (!stripeConfigForThisChannel.value) {
      this.logger.warn("Config for channel not found", {
        channelId,
      });

      return err(
        new AppIsNotConfiguredResponse(
          appContextContainer.getContextValue(),
          new BaseError("No config found for channel"),
        ),
      );
    }

    appContextContainer.set({
      stripeEnv: stripeConfigForThisChannel.value.getStripeEnvValue(),
    });

    const restrictedKey = stripeConfigForThisChannel.value.restrictedKey;

    const stripePaymentIntentsApi = this.stripePaymentIntentsApiFactory.create({
      key: restrictedKey,
    });

    this.logger.debug("Canceling Stripe payment intent with id", {
      id: transaction.pspReference,
    });

    const stripePaymentIntentId = createStripePaymentIntentId(transaction.pspReference);

    const cancelPaymentIntentResult = await stripePaymentIntentsApi.cancelPaymentIntent({
      id: stripePaymentIntentId,
    });

    if (cancelPaymentIntentResult.isErr()) {
      const error = mapStripeErrorToApiError(cancelPaymentIntentResult.error);

      const alreadyCanceledPaymentIntent = await this.getAlreadyCanceledPaymentIntent({
        error,
        stripePaymentIntentId,
        stripePaymentIntentsApi,
      });

      if (alreadyCanceledPaymentIntent) {
        this.logger.info("Payment intent was already canceled in Stripe", {
          cancellationReason: alreadyCanceledPaymentIntent.cancellation_reason,
        });

        return this.success({
          paymentIntent: alreadyCanceledPaymentIntent,
          stripePaymentIntentId,
          transactionResult: new CancelSuccessResult(
            "Payment intent was already cancelled in Stripe",
          ),
          /*
           * Sent without a time, so a new event is dated when Saleor records it. Saleor counts a
           * CANCEL_SUCCESS only when it is newer than every CANCEL_FAILURE of the same
           * pspReference, and canceled_at can be older than one an earlier refusal left.
           */
          timestamp: null,
        });
      }

      const config = {
        id: stripeConfigForThisChannel.value.id,
        name: stripeConfigForThisChannel.value.name,
      };

      after(() => args.problemReporter.reportApiProblem(error, config));

      this.logger.warn("Failed to cancel payment intent", {
        error,
      });

      return ok(
        new TransactionCancelationRequestedUseCaseResponses.Failure({
          stripePaymentIntentId,
          transactionResult: new CancelFailureResult(),
          error,
          appContext: appContextContainer.getContextValue(),
        }),
      );
    }

    return this.success({
      paymentIntent: cancelPaymentIntentResult.value,
      stripePaymentIntentId,
      transactionResult: new CancelSuccessResult(),
      timestamp: createTimestampFromPaymentIntent(cancelPaymentIntentResult.value),
    });
  }

  /**
   * The PaymentIntent, when Stripe refused to cancel it because it is already canceled. Stripe
   * cancels an authorization nobody captured once it expires (7 days for cards) and the app reports
   * that from the payment_intent.canceled webhook. A CANCEL_FAILURE answer here would hide that
   * CANCEL_SUCCESS (Saleor takes a newer CANCEL_FAILURE of the same pspReference over it) and
   * Saleor would show the whole amount as authorized again.
   *
   * Null for any other refusal, or when the PaymentIntent cannot be read: the request then fails
   * as Stripe answered it.
   */
  private async getAlreadyCanceledPaymentIntent(args: {
    error: StripeApiError;
    stripePaymentIntentId: StripePaymentIntentId;
    stripePaymentIntentsApi: IStripePaymentIntentsApi;
  }): Promise<Stripe.PaymentIntent | null> {
    if (
      !(args.error instanceof StripeInvalidRequestError) ||
      args.error.stripeCode !== "payment_intent_unexpected_state"
    ) {
      return null;
    }

    const paymentIntentResult = await args.stripePaymentIntentsApi.getPaymentIntent({
      id: args.stripePaymentIntentId,
    });

    if (paymentIntentResult.isErr()) {
      this.logger.warn("Failed to read the payment intent Stripe refused to cancel", {
        error: mapStripeErrorToApiError(paymentIntentResult.error),
      });

      return null;
    }

    return paymentIntentResult.value.status === "canceled" ? paymentIntentResult.value : null;
  }

  private success(args: {
    paymentIntent: Stripe.PaymentIntent;
    stripePaymentIntentId: StripePaymentIntentId;
    transactionResult: CancelSuccessResult;
    timestamp: Date | null;
  }): UseCaseExecuteResult {
    const saleorMoneyResult = resolveSaleorMoneyFromStripePaymentIntent(args.paymentIntent);

    if (saleorMoneyResult.isErr()) {
      this.logger.error("Failed to create Saleor money", {
        error: saleorMoneyResult.error,
      });

      return err(
        new BrokenAppResponse(appContextContainer.getContextValue(), saleorMoneyResult.error),
      );
    }

    return ok(
      new TransactionCancelationRequestedUseCaseResponses.Success({
        saleorMoney: saleorMoneyResult.value,
        stripePaymentIntentId: args.stripePaymentIntentId,
        transactionResult: args.transactionResult,
        timestamp: args.timestamp,
        appContext: appContextContainer.getContextValue(),
      }),
    );
  }
}
