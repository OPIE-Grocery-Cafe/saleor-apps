import { type APL, type AuthData } from "@saleor/app-sdk/APL";
import { ObservabilityAttributes } from "@saleor/apps-otel/src/observability-attributes";
import { captureException } from "@sentry/nextjs";
import { err, ok, type Result } from "neverthrow";
import { after } from "next/server";
import type Stripe from "stripe";

import { appContextContainer } from "@/lib/app-context";
import { BaseError } from "@/lib/errors";
import { createLogger } from "@/lib/logger";
import { loggerContext } from "@/lib/logger-context";
import { type AppConfigRepo } from "@/modules/app-config/repositories/app-config-repo";
import { type StripeProblemReporter } from "@/modules/app-problems";
import { type SaleorApiUrl } from "@/modules/saleor/saleor-api-url";
import {
  type ITransactionEventReporter,
  TransactionEventReporterErrors,
} from "@/modules/saleor/transaction-event-reporter";
import { StripeClient } from "@/modules/stripe/stripe-client";
import { type StripeEnv } from "@/modules/stripe/stripe-env";
import { type StripeRestrictedKey } from "@/modules/stripe/stripe-restricted-key";
import { type StripeWebhookManager } from "@/modules/stripe/stripe-webhook-manager";
import {
  type AllowedStripeObjectMetadata,
  type IStripeEventVerify,
  type IStripePaymentIntentsApiFactory,
} from "@/modules/stripe/types";
import {
  TransactionRecorderError,
  type TransactionRecorderRepo,
} from "@/modules/transactions-recording/repositories/transaction-recorder-repo";

import { StripePaymentIntentHandler } from "./stripe-object-handlers/stripe-payment-intent-handler";
import { StripeRefundHandler } from "./stripe-object-handlers/stripe-refund-handler";
import {
  ObjectCreatedOutsideOfSaleorResponse,
  type PossibleStripeWebhookErrorResponses,
  type PossibleStripeWebhookSuccessResponses,
  StripeWebhookAppIsNotConfiguredResponse,
  StripeWebhookIgnoredObjectResponse,
  StripeWebhookMalformedRequestResponse,
  StripeWebhookSeverErrorResponse,
  StripeWebhookSuccessResponse,
  StripeWebhookTransactionMissingResponse,
} from "./stripe-webhook-responses";
import { type WebhookParams } from "./webhook-params";

type R = Promise<
  Result<PossibleStripeWebhookSuccessResponses, PossibleStripeWebhookErrorResponses>
>;

type StripeVerifyEventFactory = (stripeClient: StripeClient) => IStripeEventVerify;
type SaleorTransactionEventReporterFactory = (authData: AuthData) => ITransactionEventReporter;
type ProblemReporterFactory = (authData: AuthData) => StripeProblemReporter;

const ObjectMetadataMissingError = BaseError.subclass("ObjectMetadataMissingError");
const UnsupportedObjectError = BaseError.subclass("UnsupportedObjectError");
const LegacyWebhookSignatureError = BaseError.subclass("LegacyWebhookSignatureError");

export class StripeWebhookUseCase {
  private appConfigRepo: AppConfigRepo;
  private webhookEventVerifyFactory: StripeVerifyEventFactory;
  private apl: APL;
  private logger = createLogger("StripeWebhookUseCase");
  private transactionRecorder: TransactionRecorderRepo;
  private transactionEventReporterFactory: SaleorTransactionEventReporterFactory;
  private problemReporterFactory: ProblemReporterFactory;
  private webhookManager: StripeWebhookManager;
  private stripePaymentIntentsApiFactory: IStripePaymentIntentsApiFactory;

  constructor(deps: {
    appConfigRepo: AppConfigRepo;
    webhookEventVerifyFactory: StripeVerifyEventFactory;
    apl: APL;
    transactionRecorder: TransactionRecorderRepo;
    transactionEventReporterFactory: SaleorTransactionEventReporterFactory;
    problemReporterFactory: ProblemReporterFactory;
    webhookManager: StripeWebhookManager;
    stripePaymentIntentsApiFactory: IStripePaymentIntentsApiFactory;
  }) {
    this.appConfigRepo = deps.appConfigRepo;
    this.webhookEventVerifyFactory = deps.webhookEventVerifyFactory;
    this.apl = deps.apl;
    this.transactionRecorder = deps.transactionRecorder;
    this.transactionEventReporterFactory = deps.transactionEventReporterFactory;
    this.problemReporterFactory = deps.problemReporterFactory;
    this.webhookManager = deps.webhookManager;
    this.stripePaymentIntentsApiFactory = deps.stripePaymentIntentsApiFactory;
  }

  private async removeStripeWebhook({
    webhookId,
    restrictedKey,
  }: {
    webhookId: string;
    restrictedKey: StripeRestrictedKey;
  }) {
    const result = await this.webhookManager.removeWebhook({ webhookId, restrictedKey });

    if (result.isErr()) {
      this.logger.warn(`Failed to remove webhook ${webhookId}`, result.error);

      return err(new BaseError("Failed to remove webhook", { cause: result.error }));
    }

    this.logger.info(`Webhook ${webhookId} removed successfully`);

    return ok(null);
  }

  private async processEvent({
    event,
    saleorApiUrl,
    appId,
    stripeEnv,
    restrictedKey,
  }: {
    event: Stripe.Event;
    saleorApiUrl: SaleorApiUrl;
    appId: string;
    stripeEnv: StripeEnv;
    restrictedKey: StripeRestrictedKey;
  }) {
    switch (event.data.object.object) {
      case "payment_intent": {
        loggerContext.set(ObservabilityAttributes.PSP_REFERENCE, event.data.object.id);

        const meta = event.data.object.metadata as AllowedStripeObjectMetadata;

        if (!meta?.saleor_transaction_id) {
          return err(
            new ObjectMetadataMissingError(
              "Missing metadata on object, it was not created by Saleor",
              {
                props: {
                  meta,
                },
              },
            ),
          );
        }

        if (meta.saleor_app_id && meta.saleor_app_id !== appId) {
          return err(
            new ObjectMetadataMissingError(
              "PaymentIntent belongs to a different Saleor installation",
              {
                props: {
                  meta,
                  expectedAppId: appId,
                },
              },
            ),
          );
        }

        const handler = new StripePaymentIntentHandler();

        const stripePaymentIntentsApi = this.stripePaymentIntentsApiFactory.create({
          key: restrictedKey,
        });

        return handler.processPaymentIntentEvent({
          event,
          stripeEnv,
          transactionRecorder: this.transactionRecorder,
          appId,
          saleorApiUrl,
          stripePaymentIntentsApi,
        });
      }

      case "refund": {
        loggerContext.set("stripeRefundId", event.data.object.id);

        const meta = event.data.object.metadata as AllowedStripeObjectMetadata;

        if (!meta?.saleor_transaction_id) {
          return err(
            new ObjectMetadataMissingError(
              "Missing metadata on object, it was not created by Saleor",
              {
                props: {
                  meta,
                },
              },
            ),
          );
        }

        if (meta.saleor_app_id && meta.saleor_app_id !== appId) {
          return err(
            new ObjectMetadataMissingError("Refund belongs to a different Saleor installation", {
              props: {
                meta,
                expectedAppId: appId,
              },
            }),
          );
        }

        const handler = new StripeRefundHandler();

        return (
          await handler.processRefundEvent({
            event,
            stripeEnv,
            transactionRecorder: this.transactionRecorder,
            appId,
            saleorApiUrl,
          })
        ).map((report) => [report]);
      }

      default: {
        return err(
          new UnsupportedObjectError(
            `Support for object ${event.data.object.object} not implemented`,
          ),
        );
      }
    }
  }

  /**
   * It handles case when
   * 1. App was installed and configured. Webhook exists in Stripe
   * 2. App is removed - webhook is not
   * 3. App is reinstalled and configured again
   * 4. There are now 2 webhooks - old and new. Old one will always fail.
   *
   * At this point we detect an old webhook because it has different appId in URL (from previous installation).
   * Now we can use that to fetch old config from DB and remove the webhook.
   * The webhook is removed only after the event verifies with the old config's own signing secret,
   * so a request to the old URL that Stripe did not sign removes nothing.
   */
  private async processLegacyWebhook({
    rawBody,
    signatureHeader,
    webhookParams,
  }: {
    rawBody: string;
    signatureHeader: string;
    webhookParams: WebhookParams;
  }) {
    const legacyConfig = await this.appConfigRepo.getStripeConfig({
      configId: webhookParams.configurationId,
      // Use app ID from webhook, not AuthData, so we have it frozen in time
      appId: webhookParams.appId,
      saleorApiUrl: webhookParams.saleorApiUrl,
    });

    if (legacyConfig.isErr()) {
      captureException(
        new BaseError(
          "Failed to fetch config attached to legacy Webhook, this requires manual cleanup",
          {
            cause: legacyConfig.error,
          },
        ),
      );

      return err(
        new BaseError("Failed to fetch legacy config", {
          cause: legacyConfig.error,
        }),
      );
    }

    if (!legacyConfig.value) {
      this.logger.error("Legacy config is empty, this requires manual cleanup");

      return err(new BaseError("Legacy config is empty"));
    }

    const legacyEventVerifier = this.webhookEventVerifyFactory(
      StripeClient.createFromRestrictedKey(legacyConfig.value.restrictedKey),
    );

    const legacyEvent = legacyEventVerifier.verifyEvent({
      rawBody,
      webhookSecret: legacyConfig.value.webhookSecret,
      signatureHeader,
    });

    if (legacyEvent.isErr()) {
      return err(
        new LegacyWebhookSignatureError(
          "Legacy webhook event failed signature verification, webhook was not removed",
          { cause: legacyEvent.error },
        ),
      );
    }

    const removalResult = await this.removeStripeWebhook({
      webhookId: legacyConfig.value.webhookId,
      restrictedKey: legacyConfig.value.restrictedKey,
    });

    if (removalResult.isErr()) {
      return err(new BaseError("Failed to remove legacy webhook", { cause: removalResult.error }));
    }

    return ok(null);
  }

  async execute({
    rawBody,
    signatureHeader,
    webhookParams,
  }: {
    /**
     * Raw request body for signature verification
     */
    rawBody: string;
    /**
     * Header that Stripe sends with webhook
     */
    signatureHeader: string;
    /**
     * Parsed params that come from Stripe Webhook
     */
    webhookParams: WebhookParams;
  }): R {
    this.logger.debug("Executing");
    const authData = await this.apl.get(webhookParams.saleorApiUrl);

    if (!authData) {
      captureException(
        new BaseError("AuthData from APL is empty, installation may be broken"),
        (s) => s.setLevel("warning"),
      );

      return err(new StripeWebhookAppIsNotConfiguredResponse());
    }

    if (authData.appId !== webhookParams.appId) {
      this.logger.warn(
        "Received webhook with different appId than expected. There may be old webhook from uninstalled app. Will try to remove it now.",
      );

      const processingResult = await this.processLegacyWebhook({
        rawBody,
        signatureHeader,
        webhookParams,
      });

      if (processingResult.isErr()) {
        this.logger.warn("Received legacy webhook but failed to handle removing it", {
          error: processingResult.error,
        });

        if (processingResult.error instanceof LegacyWebhookSignatureError) {
          return err(new StripeWebhookMalformedRequestResponse());
        }

        return err(new StripeWebhookAppIsNotConfiguredResponse());
      } else {
        return ok(new StripeWebhookSuccessResponse());
      }
    }

    const transactionEventReporter = this.transactionEventReporterFactory(authData);
    const problemReporter = this.problemReporterFactory(authData);

    const config = await this.appConfigRepo.getStripeConfig({
      configId: webhookParams.configurationId,
      appId: authData.appId,
      saleorApiUrl: webhookParams.saleorApiUrl,
    });

    this.logger.debug("Configuration for config resolved");

    if (config.isErr()) {
      this.logger.error("Failed to fetch config from database", {
        error: config.error,
      });

      captureException(config.error);

      return err(new StripeWebhookAppIsNotConfiguredResponse());
    }

    if (!config.value) {
      /*
       * Not an app error - Stripe may keep sending events for a deleted config (orphaned webhook).
       * Surfaced to the user via AppProblems below instead of alerting us.
       */
      this.logger.warn("Config for given webhook is missing");

      after(() => problemReporter.reportConfigMissing(webhookParams.configurationId));

      return err(new StripeWebhookAppIsNotConfiguredResponse());
    }

    appContextContainer.set({
      stripeEnv: config.value.getStripeEnvValue(),
    });

    const stripeClient = StripeClient.createFromRestrictedKey(config.value.restrictedKey);
    const eventVerifier = this.webhookEventVerifyFactory(stripeClient);

    const event = eventVerifier.verifyEvent({
      rawBody,
      webhookSecret: config.value.webhookSecret,
      signatureHeader,
    });

    this.logger.debug("Event verified");

    if (event.isErr()) {
      this.logger.error("Failed to verify event", {
        error: event.error,
      });

      const configName = config.value.name;

      after(() =>
        problemReporter.reportWebhookSecretMismatch(webhookParams.configurationId, configName),
      );

      return err(new StripeWebhookMalformedRequestResponse());
    }

    this.logger.debug(`Resolved event type: ${event.value.type}`);

    const processingResult = await this.processEvent({
      event: event.value,
      saleorApiUrl: webhookParams.saleorApiUrl,
      appId: authData.appId,
      stripeEnv: config.value.getStripeEnvValue(),
      restrictedKey: config.value.restrictedKey,
    });

    if (processingResult.isErr()) {
      /*
       * Verified events this installation has nothing to do with are acknowledged with 200, so Stripe
       * does not retry them for days and disable the endpoint (D-301).
       */
      if (processingResult.error instanceof ObjectMetadataMissingError) {
        this.logger.info("Ignored Stripe event for an object not created by this installation", {
          reason: processingResult.error.message,
          eventType: event.value.type,
          eventId: event.value.id,
        });

        return ok(new ObjectCreatedOutsideOfSaleorResponse());
      }

      if (processingResult.error instanceof UnsupportedObjectError) {
        const objectType = event.value.data.object.object;
        const eventType = event.value.type;

        this.logger.warn(
          `Ignored Stripe event ${eventType} for unhandled object type ${objectType}`,
          {
            objectType,
            eventType,
            eventId: event.value.id,
          },
        );

        return ok(new StripeWebhookIgnoredObjectResponse());
      }

      this.logger.error("Failed to process event", {
        error: processingResult.error,
      });

      if (processingResult.error instanceof TransactionRecorderError.TransactionMissingError) {
        return err(new StripeWebhookTransactionMissingResponse());
      }

      return err(new StripeWebhookSeverErrorResponse());
    }

    const [firstReport] = processingResult.value;

    loggerContext.set(ObservabilityAttributes.TRANSACTION_ID, firstReport.saleorTransactionId);
    loggerContext.set("amount", firstReport.saleorMoney.amount);
    loggerContext.set("result", firstReport.transactionResult.result);

    /*
     * One Stripe event can call for more than one Saleor event: a capture below the authorization is
     * its charge, then what Stripe released (OPI-415). Each is reported in order; one Saleor already
     * has is skipped, so a redelivery after a failure reports only what is missing.
     */
    for (const report of processingResult.value) {
      const reportResult = await transactionEventReporter.reportTransactionEvent(
        report.resolveEventReportVariables(),
      );
      const reported = {
        result: report.transactionResult.result,
        amount: report.saleorMoney.amount,
      };

      if (reportResult.isErr()) {
        if (reportResult.error instanceof TransactionEventReporterErrors.AlreadyReportedError) {
          this.logger.info("Transaction event already reported", reported);

          continue;
        }

        if (
          reportResult.error instanceof TransactionEventReporterErrors.AuthorizationConflictError
        ) {
          /*
           * Saleor already holds a transaction event of this type, and it is not this one. Stripe is
           * answered 200: a redelivery would be refused the same way, and nothing is adjusted by
           * itself. A person compares the transaction with the PaymentIntent.
           */
          this.logger.error("Saleor refused a second authorization for the transaction", {
            ...reported,
            saleorTransactionId: report.saleorTransactionId,
            pspReference: report.stripeObjectId,
            stripeEventId: event.value.id,
            stripeEventType: event.value.type,
            error: reportResult.error,
          });

          continue;
        }

        this.logger.error("Failed to report transaction event", {
          ...reported,
          error: reportResult.error,
        });

        return err(new StripeWebhookSeverErrorResponse());
      }

      this.logger.info("Transaction event reported", reported);
    }

    return ok(new StripeWebhookSuccessResponse());
  }
}
