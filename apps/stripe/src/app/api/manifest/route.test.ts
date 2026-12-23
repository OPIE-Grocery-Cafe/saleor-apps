/*
 * @vitest-environment node
 * Enforce NOT using jsdom, because it stub native Node's Request, which breaks Node24 - it requires exact instances of AbortSignals
 */
import { testApiHandler } from "next-test-api-route-handler";
import { describe, expect, it, vi } from "vitest";

import packageJson from "@/package.json";

import * as manifestHandlers from "./route";

vi.mock("@/lib/env", async () => {
  const originalModule = await vi.importActual("@/lib/env");

  return {
    env: {
      // @ts-expect-error - it doesn't inherit the type
      ...originalModule.env,
      APP_IFRAME_BASE_URL: "https://localhost:3000",
      APP_API_BASE_URL: "https://localhost:3000",
    },
  };
});

describe("Manifest handler", async () => {
  it("Reports the app's package version", async () => {
    await testApiHandler({
      appHandler: manifestHandlers,
      async test({ fetch }) {
        const body = await fetch({ method: "GET" }).then((r) => r.json());

        expect(body.version).toBe(packageJson.version);
      },
    });
  });

  /**
   * Verify snapshot - if your changes cause manifest to be different, ensure changes are expected
   */
  it("Renders manifest matching snapshot", async () => {
    await testApiHandler({
      appHandler: manifestHandlers,
      async test({ fetch }) {
        const body = await fetch({
          method: "GET",
        }).then((r) => r.json());

        expect(body).toMatchInlineSnapshot(
          {
            version: expect.any(String),
          }, `
          {
            "about": "App that allows merchants using the Saleor e-commerce platform to accept online payments from customers using Stripe as their payment processor.",
            "appUrl": "https://localhost:3000",
            "author": "Saleor Commerce",
            "brand": {
              "logo": {
                "default": "https://localhost:3000/logo.png",
              },
            },
            "dataPrivacyUrl": "https://saleor.io/legal/privacy/",
            "extensions": [],
            "homepageUrl": "https://github.com/saleor/apps",
            "id": "saleor.app.payment.stripe",
            "name": "Stripe",
            "permissions": [
              "HANDLE_PAYMENTS",
            ],
            "requiredSaleorVersion": ">=3.21 <4",
            "supportUrl": "https://saleor.io/discord",
            "tokenTargetUrl": "https://localhost:3000/api/register",
            "version": Any<String>,
            "webhooks": [
              {
                "isActive": true,
                "name": "Stripe Payment Gateway Initialize",
                "query": "subscription PaymentGatewayInitializeSession { event { ...PaymentGatewayInitializeSessionEvent }}fragment EventMetadata on Event { version recipient { id }}fragment Channel on Channel { id slug}fragment SourceObject on OrderOrCheckout { ... on Checkout { __typename id channel { ...Channel } } ... on Order { __typename id channel { ...Channel } }}fragment PaymentGatewayInitializeSessionEvent on PaymentGatewayInitializeSession { ...EventMetadata sourceObject { ...SourceObject }}",
                "syncEvents": [
                  "PAYMENT_GATEWAY_INITIALIZE_SESSION",
                ],
                "targetUrl": "https://localhost:3000/api/webhooks/saleor/payment-gateway-initialize-session",
              },
              {
                "isActive": true,
                "name": "Stripe Transaction Initialize Session",
                "query": "subscription TransactionInitializeSession { event { ...TransactionInitializeSessionEvent }}fragment EventMetadata on Event { version recipient { id }}fragment Channel on Channel { id slug}fragment SourceObject on OrderOrCheckout { ... on Checkout { __typename id channel { ...Channel } } ... on Order { __typename id channel { ...Channel } }}fragment TransactionInitializeSessionEvent on TransactionInitializeSession { ...EventMetadata action { amount currency actionType } data transaction { id } sourceObject { ...SourceObject ... on Checkout { user { id } } } idempotencyKey}",
                "syncEvents": [
                  "TRANSACTION_INITIALIZE_SESSION",
                ],
                "targetUrl": "https://localhost:3000/api/webhooks/saleor/transaction-initialize-session",
              },
              {
                "isActive": true,
                "name": "Stripe Transaction Process Session",
                "query": "subscription TransactionProcessSession { event { ...TransactionProcessSessionEvent }}fragment EventMetadata on Event { version recipient { id }}fragment Channel on Channel { id slug}fragment SourceObject on OrderOrCheckout { ... on Checkout { __typename id channel { ...Channel } } ... on Order { __typename id channel { ...Channel } }}fragment TransactionProcessSessionEvent on TransactionProcessSession { ...EventMetadata transaction { pspReference } action { amount actionType } sourceObject { ...SourceObject }}",
                "syncEvents": [
                  "TRANSACTION_PROCESS_SESSION",
                ],
                "targetUrl": "https://localhost:3000/api/webhooks/saleor/transaction-process-session",
              },
              {
                "isActive": true,
                "name": "Stripe Transaction Charge Requested",
                "query": "subscription TransactionChargeRequested { event { ...TransactionChargeRequestedEvent }}fragment EventMetadata on Event { version recipient { id }}fragment Channel on Channel { id slug}fragment TransactionChargeRequestedEvent on TransactionChargeRequested { ...EventMetadata action { amount currency } transaction { id pspReference checkout { id channel { ...Channel } } order { id channel { ...Channel } } }}",
                "syncEvents": [
                  "TRANSACTION_CHARGE_REQUESTED",
                ],
                "targetUrl": "https://localhost:3000/api/webhooks/saleor/transaction-charge-requested",
              },
              {
                "isActive": true,
                "name": "Stripe Transaction Cancelation Requested",
                "query": "subscription TransactionCancelationRequested { event { ...TransactionCancelationRequestedEvent }}fragment EventMetadata on Event { version recipient { id }}fragment Channel on Channel { id slug}fragment TransactionCancelationRequestedEvent on TransactionCancelationRequested { ...EventMetadata transaction { id pspReference checkout { id channel { ...Channel } } order { id channel { ...Channel } } }}",
                "syncEvents": [
                  "TRANSACTION_CANCELATION_REQUESTED",
                ],
                "targetUrl": "https://localhost:3000/api/webhooks/saleor/transaction-cancelation-requested",
              },
              {
                "isActive": true,
                "name": "Stripe Transaction Refund Requested",
                "query": "subscription TransactionRefundRequested { event { ...TransactionRefundRequestedEvent }}fragment EventMetadata on Event { version recipient { id }}fragment Channel on Channel { id slug}fragment TransactionRefundRequestedEvent on TransactionRefundRequested { ...EventMetadata action { amount currency } transaction { id pspReference checkout { id channel { ...Channel } } order { id channel { ...Channel } } }}",
                "syncEvents": [
                  "TRANSACTION_REFUND_REQUESTED",
                ],
                "targetUrl": "https://localhost:3000/api/webhooks/saleor/transaction-refund-requested",
              },
              {
                "isActive": true,
                "name": "Stripe Payment Gateway Initialize Tokenization",
                "query": "subscription PaymentGatewayInitializeTokenization { event { ...PaymentGatewayInitializeTokenizationEvent }}fragment EventMetadata on Event { version recipient { id }}fragment Channel on Channel { id slug}fragment PaymentGatewayInitializeTokenizationEvent on PaymentGatewayInitializeTokenizationSession { ...EventMetadata issuedAt user { id email } channel { ...Channel } data}",
                "syncEvents": [
                  "PAYMENT_GATEWAY_INITIALIZE_TOKENIZATION_SESSION",
                ],
                "targetUrl": "https://localhost:3000/api/webhooks/saleor/payment-gateway-initialize-tokenization",
              },
              {
                "isActive": true,
                "name": "Stripe Payment Method Initialize Tokenization",
                "query": "subscription PaymentMethodInitializeTokenization { event { ...PaymentMethodInitializeTokenizationEvent }}fragment EventMetadata on Event { version recipient { id }}fragment Channel on Channel { id slug}fragment PaymentMethodInitializeTokenizationEvent on PaymentMethodInitializeTokenizationSession { ...EventMetadata issuedAt user { id email } channel { ...Channel } data paymentFlowToSupport}",
                "syncEvents": [
                  "PAYMENT_METHOD_INITIALIZE_TOKENIZATION_SESSION",
                ],
                "targetUrl": "https://localhost:3000/api/webhooks/saleor/payment-method-initialize-tokenization",
              },
              {
                "isActive": true,
                "name": "Stripe Payment Method Process Tokenization",
                "query": "subscription PaymentMethodProcessTokenization { event { ...PaymentMethodProcessTokenizationEvent }}fragment EventMetadata on Event { version recipient { id }}fragment Channel on Channel { id slug}fragment PaymentMethodProcessTokenizationEvent on PaymentMethodProcessTokenizationSession { ...EventMetadata user { id email } channel { ...Channel } data id}",
                "syncEvents": [
                  "PAYMENT_METHOD_PROCESS_TOKENIZATION_SESSION",
                ],
                "targetUrl": "https://localhost:3000/api/webhooks/saleor/payment-method-process-tokenization",
              },
              {
                "isActive": true,
                "name": "Stripe List Stored Payment Methods",
                "query": "subscription ListStoredPaymentMethods { event { ...ListStoredPaymentMethodsEvent }}fragment EventMetadata on Event { version recipient { id }}fragment Channel on Channel { id slug}fragment ListStoredPaymentMethodsEvent on ListStoredPaymentMethods { ...EventMetadata user { id email } channel { ...Channel }}",
                "syncEvents": [
                  "LIST_STORED_PAYMENT_METHODS",
                ],
                "targetUrl": "https://localhost:3000/api/webhooks/saleor/list-stored-payment-methods",
              },
              {
                "isActive": true,
                "name": "Stripe Stored Payment Method Delete Requested",
                "query": "subscription StoredPaymentMethodDeleteRequested { event { ...StoredPaymentMethodDeleteRequestedEvent }}fragment EventMetadata on Event { version recipient { id }}fragment Channel on Channel { id slug}fragment StoredPaymentMethodDeleteRequestedEvent on StoredPaymentMethodDeleteRequested { ...EventMetadata user { id email } channel { ...Channel } paymentMethodId}",
                "syncEvents": [
                  "STORED_PAYMENT_METHOD_DELETE_REQUESTED",
                ],
                "targetUrl": "https://localhost:3000/api/webhooks/saleor/stored-payment-method-delete-requested",
              },
            ],
          }
        `);
      },
    });
  });
});
