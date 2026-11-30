/*
 * @vitest-environment node
 */
import { createHmac } from "node:crypto";

import { testApiHandler } from "next-test-api-route-handler";
import { beforeEach, describe, expect, it, vi } from "vitest";

import * as handlers from "./route";

const mocks = vi.hoisted(() => ({ aplGet: vi.fn(), close: vi.fn() }));

vi.mock("@/lib/env", async () => {
  const originalModule = await vi.importActual("@/lib/env");

  return {
    env: {
      // @ts-expect-error - it doesn't inherit the type
      ...originalModule.env,
      OPIE_INTERNAL_SECRET: "s".repeat(32),
      OPIE_INTERNAL_PREVIOUS_SECRET: undefined,
    },
  };
});
vi.mock("@/lib/saleor-app", () => ({ saleorApp: { apl: { get: mocks.aplGet } } }));
vi.mock("@/modules/postgres/postgres", () => ({ getStripePostgresPool: () => ({}) }));
vi.mock("@/modules/app-config/repositories/app-config-repo-impl", () => ({
  appConfigRepoImpl: {},
}));
vi.mock("@/modules/stored-payment-methods/customer-close", () => ({
  StoredPaymentCustomerCloser: class {
    close = mocks.close;
  },
}));

const SECRET = "s".repeat(32);
const API = "https://saleor.example.com/graphql/";
const USER = "VXNlcjo0Mg==";

function signed(body: Record<string, unknown>, { secret = SECRET, offset = 0 } = {}) {
  const timestamp = String(Math.floor(Date.now() / 1000) + offset);
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}.${String(body.saleor_user_id)}.${String(body.saleor_api_url)}`)
    .digest("hex");

  return {
    method: "POST" as const,
    headers: {
      "content-type": "application/json",
      "x-opie-timestamp": timestamp,
      "x-opie-signature": `v1=${signature}`,
    },
    body: JSON.stringify(body),
  };
}

const body = { saleor_api_url: API, saleor_user_id: USER, request_id: "account-deletion:1:stripe" };

describe("POST /api/internal/customer-close", () => {
  beforeEach(() => {
    mocks.aplGet.mockResolvedValue({ appId: "app-id", token: "token", saleorApiUrl: API });
    mocks.close.mockResolvedValue({ status: "closed" });
  });

  it("closes the signed request's customer and answers its status", async () => {
    await testApiHandler({
      appHandler: handlers,
      async test({ fetch }) {
        const response = await fetch(signed(body));

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        await expect(response.json()).resolves.toStrictEqual({ status: "closed" });
      },
    });
    expect(mocks.close).toHaveBeenCalledWith(
      { saleorApiUrl: API, appId: "app-id" },
      USER,
      "account-deletion:1:stripe",
    );
  });

  it("answers pending as Stripe's hold", async () => {
    mocks.close.mockResolvedValue({ status: "pending", reason: "open_dispute" });
    await testApiHandler({
      appHandler: handlers,
      async test({ fetch }) {
        const response = await fetch(signed(body));

        await expect(response.json()).resolves.toStrictEqual({
          status: "pending",
          reason: "open_dispute",
        });
      },
    });
  });

  it.each([
    ["a wrong secret", signed(body, { secret: "w".repeat(32) })],
    ["a stale timestamp", signed(body, { offset: -301 })],
    [
      "another user's signature",
      { ...signed(body), body: JSON.stringify({ ...body, saleor_user_id: "VXNlcjo0Mw==" }) },
    ],
  ])("refuses %s (401) and closes nothing", async (_name, init) => {
    await testApiHandler({
      appHandler: handlers,
      async test({ fetch }) {
        const response = await fetch(init);

        expect(response.status).toBe(401);
      },
    });
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it("refuses a request without the user or request ID (400)", async () => {
    await testApiHandler({
      appHandler: handlers,
      async test({ fetch }) {
        const response = await fetch(signed({ saleor_api_url: API, saleor_user_id: USER }));

        expect(response.status).toBe(400);
      },
    });
  });

  it("answers 404 without the installation and 502 when the close fails", async () => {
    mocks.aplGet.mockResolvedValueOnce(undefined);
    mocks.close.mockRejectedValue(new Error("Stripe is down for cus_123"));
    await testApiHandler({
      appHandler: handlers,
      async test({ fetch }) {
        expect((await fetch(signed(body))).status).toBe(404);
        const failed = await fetch(signed(body));

        expect(failed.status).toBe(502);
        // Stripe's message (it can name the customer) is not passed on.
        await expect(failed.json()).resolves.toStrictEqual({ error: "Customer close failed" });
      },
    });
  });
});
