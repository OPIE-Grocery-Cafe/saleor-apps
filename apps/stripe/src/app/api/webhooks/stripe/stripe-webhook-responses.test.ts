import { describe, expect, it } from "vitest";

import {
  ObjectCreatedOutsideOfSaleorResponse,
  StripeWebhookAppIsNotConfiguredResponse,
  StripeWebhookIgnoredObjectResponse,
  StripeWebhookMalformedRequestResponse,
  StripeWebhookSeverErrorResponse,
  StripeWebhookSuccessResponse,
  StripeWebhookTransactionMissingResponse,
} from "./stripe-webhook-responses";

describe("StripeWebhookSuccessResponse", () => {
  it("Returns response with status 200 and fixed message to Stripe", async () => {
    const response = new StripeWebhookSuccessResponse().getResponse();

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toMatchInlineSnapshot(`"Ok"`);
  });
});

describe("StripeWebhookMalformedRequestResponse", () => {
  it("Returns response with status 400 and fixed message to Stripe", async () => {
    const response = new StripeWebhookMalformedRequestResponse().getResponse();

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toMatchInlineSnapshot(`"Malformed request"`);
  });
});

describe("StripeWebhookAppIsNotConfiguredResponse", () => {
  it("Returns response with status 400 and fixed message to Stripe", async () => {
    const response = new StripeWebhookAppIsNotConfiguredResponse().getResponse();

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toMatchInlineSnapshot(`"App is not configured"`);
  });
});

describe("StripeWebhookSeverErrorResponse", () => {
  it("Returns response with status 500 and fixed message to Stripe", async () => {
    const response = new StripeWebhookSeverErrorResponse().getResponse();

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toMatchInlineSnapshot(`"Server error"`);
  });
});

describe("StripeWebhookTransactionMissingResponse", () => {
  it("Returns response with status 400 and fixed message to Stripe", async () => {
    const response = new StripeWebhookTransactionMissingResponse().getResponse();

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toMatchInlineSnapshot(`"Transaction is missing"`);
  });
});

describe("ObjectCreatedOutsideOfSaleorResponse", () => {
  it("Returns response with status 200, so Stripe does not retry an event for an object Saleor did not create", async () => {
    const response = new ObjectCreatedOutsideOfSaleorResponse().getResponse();

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toMatchInlineSnapshot(
      `"Object created outside of Saleor is not processable"`,
    );
  });
});

describe("StripeWebhookIgnoredObjectResponse", () => {
  it("Returns response with status 200, so Stripe does not retry an event for an unhandled object type", async () => {
    const response = new StripeWebhookIgnoredObjectResponse().getResponse();

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toMatchInlineSnapshot(
      `"Object type is not handled, event ignored"`,
    );
  });
});
