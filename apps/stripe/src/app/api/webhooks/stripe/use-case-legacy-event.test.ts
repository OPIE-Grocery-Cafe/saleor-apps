import { type APL } from "@saleor/app-sdk/APL";
import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mockedAppConfigRepo } from "@/__tests__/mocks/app-config-repo";
import { mockAdyenWebhookUrl } from "@/__tests__/mocks/constants";
import { mockAuthData } from "@/__tests__/mocks/mock-auth-data";
import { mockedStripeConfig } from "@/__tests__/mocks/mock-stripe-config";
import { mockedStripePaymentIntentsApi } from "@/__tests__/mocks/mocked-stripe-payment-intents-api";
import { mockedStripePublishableKey } from "@/__tests__/mocks/mocked-stripe-publishable-key";
import { mockedStripeRestrictedKey } from "@/__tests__/mocks/mocked-stripe-restricted-key";
import { MockedTransactionRecorder } from "@/__tests__/mocks/mocked-transaction-recorder";
import { getMockedPaymentIntentSucceededEvent } from "@/__tests__/mocks/stripe-events/mocked-payment-intent-succeeded";
import { BaseError } from "@/lib/errors";
import { StripeConfig } from "@/modules/app-config/domain/stripe-config";
import { StripeProblemReporter } from "@/modules/app-problems";
import { type ITransactionEventReporter } from "@/modules/saleor/transaction-event-reporter";
import { StripeClient } from "@/modules/stripe/stripe-client";
import { StripeWebhookManager } from "@/modules/stripe/stripe-webhook-manager";
import { createStripeWebhookSecret } from "@/modules/stripe/stripe-webhook-secret";
import { StripeWebhookSignatureValidator } from "@/modules/stripe/stripe-webhook-signature-validator";
import {
  type IStripeEventVerify,
  type IStripePaymentIntentsApiFactory,
  StripeEventParsingError,
} from "@/modules/stripe/types";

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

vi.mock("@/lib/logger", () => ({
  createLogger: () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }),
}));

describe("StripeWebhookUseCase - Legacy event cases", () => {
  const rawEventBody = JSON.stringify({ id: 1 });
  const legacySignatureHeader = "t=1,v1=legacy-signature";

  /**
   * Config of the previous installation, with its own webhook endpoint and signing secret
   */
  const legacyStripeConfig = StripeConfig.create({
    id: mockedStripeConfig.id,
    name: "legacy-config-name",
    publishableKey: mockedStripePublishableKey,
    restrictedKey: mockedStripeRestrictedKey,
    webhookSecret: createStripeWebhookSecret("whsec_LEGACY")._unsafeUnwrap(),
    webhookId: "wh_legacy",
  })._unsafeUnwrap();

  const mockApl = {
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
    getAll: vi.fn(),
  } satisfies APL;

  let instance: StripeWebhookUseCase;

  const eventVerify = {
    verifyEvent: vi.fn(),
  } satisfies IStripeEventVerify;

  const webhookParams = WebhookParams.createFromWebhookUrl(mockAdyenWebhookUrl)._unsafeUnwrap();

  const mockEventReporter = {
    reportTransactionEvent: vi.fn(),
  } satisfies ITransactionEventReporter;

  const mockTransactionRecorder = new MockedTransactionRecorder();

  const webhookManager = new StripeWebhookManager();

  const stripePaymentIntentsApiFactory = {
    create: () => mockedStripePaymentIntentsApi,
  } satisfies IStripePaymentIntentsApiFactory;

  beforeEach(() => {
    vi.spyOn(webhookManager, "removeWebhook").mockImplementation(async () => ok(null));

    mockApl.get.mockImplementation(async () => {
      return { ...mockAuthData, appId: "different-app-id" };
    });

    vi.mocked(mockedAppConfigRepo.getStripeConfig).mockImplementation(async () =>
      ok(legacyStripeConfig),
    );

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
      webhookManager,
      stripePaymentIntentsApiFactory,
    });
  });

  describe("Once event received comes from different app ID than currently resolved from AuthData", () => {
    it("Will verify the event with the legacy signing secret, then remove webhook and return 200 to Stripe", async () => {
      eventVerify.verifyEvent.mockImplementationOnce(() =>
        ok(getMockedPaymentIntentSucceededEvent()),
      );
      vi.mocked(webhookManager.removeWebhook).mockImplementationOnce(async () => ok(null));

      const result = await instance.execute({
        rawBody: rawEventBody,
        webhookParams: webhookParams,
        signatureHeader: legacySignatureHeader,
      });

      expect(eventVerify.verifyEvent).toHaveBeenCalledExactlyOnceWith({
        rawBody: rawEventBody,
        signatureHeader: legacySignatureHeader,
        webhookSecret: legacyStripeConfig.webhookSecret,
      });

      expect(webhookManager.removeWebhook).toHaveBeenCalledExactlyOnceWith({
        restrictedKey: legacyStripeConfig.restrictedKey,
        webhookId: legacyStripeConfig.webhookId,
      });

      expect(eventVerify.verifyEvent.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(webhookManager.removeWebhook).mock.invocationCallOrder[0],
      );

      expect(result._unsafeUnwrap().statusCode).toBe(200);
      expect(mockEventReporter.reportTransactionEvent).not.toHaveBeenCalled();

      expect(mockedAppConfigRepo.getStripeConfig).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          appId: webhookParams.appId,
        }),
      );
    });

    it("Will not remove webhook and return 400 to Stripe when the signature does not verify with the legacy signing secret", async () => {
      eventVerify.verifyEvent.mockImplementationOnce(() =>
        err(new StripeEventParsingError("No signatures found matching the expected signature")),
      );

      const result = await instance.execute({
        rawBody: rawEventBody,
        webhookParams: webhookParams,
        signatureHeader: "t=1,v1=forged",
      });

      expect(eventVerify.verifyEvent).toHaveBeenCalledExactlyOnceWith({
        rawBody: rawEventBody,
        signatureHeader: "t=1,v1=forged",
        webhookSecret: legacyStripeConfig.webhookSecret,
      });

      expect(webhookManager.removeWebhook).not.toHaveBeenCalled();
      expect(mockEventReporter.reportTransactionEvent).not.toHaveBeenCalled();

      expect(result._unsafeUnwrapErr()).toMatchInlineSnapshot(`
        StripeWebhookMalformedRequestResponse {
          "message": "Malformed request",
          "statusCode": 400,
        }
      `);
    });

    it("Will return 400 to Stripe without removing webhook if legacy config matching legacy event not found", async () => {
      vi.mocked(mockedAppConfigRepo.getStripeConfig).mockImplementationOnce(async () => ok(null));

      const result = await instance.execute({
        rawBody: rawEventBody,
        webhookParams: webhookParams,
        signatureHeader: "",
      });

      expect(result.isErr()).toBe(true);

      expect(result._unsafeUnwrapErr()).toMatchInlineSnapshot(`
        StripeWebhookAppIsNotConfiguredResponse {
          "message": "App is not configured",
          "statusCode": 400,
        }
      `);

      expect(mockedAppConfigRepo.getStripeConfig).toHaveBeenCalledOnce();
      expect(eventVerify.verifyEvent).not.toHaveBeenCalled();
      expect(webhookManager.removeWebhook).not.toHaveBeenCalled();
    });

    it("Will return 400 to Stripe without removing webhook if can't access DB to fetch config", async () => {
      vi.mocked(mockedAppConfigRepo.getStripeConfig).mockImplementationOnce(async () =>
        err(new BaseError("test err")),
      );

      const result = await instance.execute({
        rawBody: rawEventBody,
        webhookParams: webhookParams,
        signatureHeader: "",
      });

      expect(result.isErr()).toBe(true);

      expect(result._unsafeUnwrapErr()).toMatchInlineSnapshot(`
        StripeWebhookAppIsNotConfiguredResponse {
          "message": "App is not configured",
          "statusCode": 400,
        }
      `);

      expect(mockedAppConfigRepo.getStripeConfig).toHaveBeenCalledOnce();
      expect(eventVerify.verifyEvent).not.toHaveBeenCalled();
      expect(webhookManager.removeWebhook).not.toHaveBeenCalled();
    });

    it("Will return 400 to Stripe if a verified legacy event's webhook can't be removed", async () => {
      eventVerify.verifyEvent.mockImplementationOnce(() =>
        ok(getMockedPaymentIntentSucceededEvent()),
      );
      vi.mocked(webhookManager.removeWebhook).mockImplementationOnce(async () =>
        err(new BaseError("error removing webhook")),
      );

      const result = await instance.execute({
        rawBody: rawEventBody,
        webhookParams: webhookParams,
        signatureHeader: legacySignatureHeader,
      });

      expect(result.isErr()).toBe(true);

      expect(result._unsafeUnwrapErr()).toMatchInlineSnapshot(`
        StripeWebhookAppIsNotConfiguredResponse {
          "message": "App is not configured",
          "statusCode": 400,
        }
      `);

      expect(mockedAppConfigRepo.getStripeConfig).toHaveBeenCalledOnce();
      expect(webhookManager.removeWebhook).toHaveBeenCalledOnce();
    });
  });

  describe("With Stripe's own signature check", () => {
    const signedBody = JSON.stringify(getMockedPaymentIntentSucceededEvent());
    const stripe = StripeClient.createFromRestrictedKey(mockedStripeRestrictedKey).nativeClient;

    const createInstanceWithSignatureValidator = () =>
      new StripeWebhookUseCase({
        apl: mockApl,
        appConfigRepo: mockedAppConfigRepo,
        webhookEventVerifyFactory: (stripeClient) =>
          StripeWebhookSignatureValidator.createFromClient(stripeClient),
        transactionEventReporterFactory() {
          return mockEventReporter;
        },
        problemReporterFactory: () => new StripeProblemReporter({} as never),
        transactionRecorder: mockTransactionRecorder,
        webhookManager,
        stripePaymentIntentsApiFactory,
      });

    it("Removes nothing when the event is signed with another secret than the legacy one", async () => {
      const result = await createInstanceWithSignatureValidator().execute({
        rawBody: signedBody,
        webhookParams: webhookParams,
        signatureHeader: stripe.webhooks.generateTestHeaderString({
          payload: signedBody,
          secret: mockedStripeConfig.webhookSecret,
        }),
      });

      expect(webhookManager.removeWebhook).not.toHaveBeenCalled();
      expect(result._unsafeUnwrapErr().statusCode).toBe(400);
    });

    it("Removes the legacy webhook when the event is signed with the legacy secret", async () => {
      vi.mocked(webhookManager.removeWebhook).mockImplementationOnce(async () => ok(null));

      const result = await createInstanceWithSignatureValidator().execute({
        rawBody: signedBody,
        webhookParams: webhookParams,
        signatureHeader: stripe.webhooks.generateTestHeaderString({
          payload: signedBody,
          secret: legacyStripeConfig.webhookSecret,
        }),
      });

      expect(webhookManager.removeWebhook).toHaveBeenCalledExactlyOnceWith({
        restrictedKey: legacyStripeConfig.restrictedKey,
        webhookId: "wh_legacy",
      });
      expect(result._unsafeUnwrap().statusCode).toBe(200);
    });
  });
});
