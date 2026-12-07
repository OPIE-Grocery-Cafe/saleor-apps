/*
 * @vitest-environment node
 */
import { createHmac } from "node:crypto";

import { testApiHandler } from "next-test-api-route-handler";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppConfigRepoError } from "@/modules/app-config/repositories/app-config-repo";
import type * as VerifyInternalRequestModule from "@/modules/internal-api/verify-internal-request";

import * as handlers from "./route";

const mocks = vi.hoisted(() => ({
  aplGet: vi.fn(),
  close: vi.fn(),
  verify: vi.fn(),
  actualVerify: undefined as unknown as (...args: unknown[]) => void,
  env: {} as Record<string, unknown>,
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/env", async () => {
  const originalModule = await vi.importActual("@/lib/env");

  Object.assign(mocks.env, (originalModule as { env: Record<string, unknown> }).env);

  return { env: mocks.env };
});
vi.mock("@/lib/logger", () => ({ createLogger: () => mocks.logger }));
vi.mock("@/modules/internal-api/verify-internal-request", async () => {
  const originalModule = await vi.importActual<typeof VerifyInternalRequestModule>(
    "@/modules/internal-api/verify-internal-request",
  );

  mocks.actualVerify = originalModule.verifyInternalRequest as typeof mocks.actualVerify;

  return { ...originalModule, verifyInternalRequest: mocks.verify };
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

/** A request straight to the handler, so the body and its Content-Length are exactly as given. */
function rawRequest(raw: BodyInit, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/internal/customer-close", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
    // @ts-expect-error - Node's fetch needs it for a stream body
    duplex: "half",
  });
}

function streamOf(text: string) {
  const bytes = new TextEncoder().encode(text);

  return new ReadableStream<Uint8Array>({
    start(controller) {
      // In 1 KiB chunks, as a network body arrives.
      for (let offset = 0; offset < bytes.length; offset += 1024) {
        controller.enqueue(bytes.slice(offset, offset + 1024));
      }
      controller.close();
    },
  });
}

function expectNothingReached() {
  expect(mocks.verify).not.toHaveBeenCalled();
  expect(mocks.aplGet).not.toHaveBeenCalled();
  expect(mocks.close).not.toHaveBeenCalled();
}

describe("POST /api/internal/customer-close", () => {
  beforeEach(() => {
    mocks.env.OPIE_INTERNAL_SECRET = SECRET;
    mocks.env.OPIE_INTERNAL_PREVIOUS_SECRET = undefined;
    mocks.verify.mockImplementation(mocks.actualVerify);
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

  it.each([
    [{ status: "closed" }],
    [{ status: "no_customer" }],
    [{ status: "pending", reason: "payment_in_progress" }],
    [{ status: "pending", reason: "open_dispute" }],
  ])("answers the closer's %o with 200", async (result) => {
    mocks.close.mockResolvedValue(result);
    await testApiHandler({
      appHandler: handlers,
      async test({ fetch }) {
        const response = await fetch(signed(body));

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        await expect(response.json()).resolves.toStrictEqual(result);
      },
    });
  });

  it("accepts a request signed with the previous secret", async () => {
    const previous = "p".repeat(32);

    mocks.env.OPIE_INTERNAL_PREVIOUS_SECRET = previous;
    await testApiHandler({
      appHandler: handlers,
      async test({ fetch }) {
        expect((await fetch(signed(body, { secret: previous }))).status).toBe(200);
      },
    });
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it("answers 503 without OPIE_INTERNAL_SECRET and closes nothing", async () => {
    mocks.env.OPIE_INTERNAL_SECRET = undefined;
    await testApiHandler({
      appHandler: handlers,
      async test({ fetch }) {
        const response = await fetch(signed(body));

        expect(response.status).toBe(503);
        expect(response.headers.get("cache-control")).toBe("no-store");
      },
    });
    expectNothingReached();
  });

  it.each([
    ["null", "null"],
    ["an array", JSON.stringify([body])],
    ["a string", JSON.stringify("x")],
    ["a number", "42"],
    ["invalid JSON", "{saleor_user_id:"],
    ["an empty body", ""],
  ])("refuses %s as a body (400) before checking the signature", async (_name, raw) => {
    const response = await handlers.POST(rawRequest(raw));

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toStrictEqual({
      error: "saleor_api_url, saleor_user_id and request_id are required",
    });
    expectNothingReached();
  });

  it.each([
    ["no Content-Length", {}],
    ["an understated Content-Length", { "content-length": "64" }],
  ])("refuses a body over 4 KiB with %s (413)", async (_name, headers) => {
    const raw = JSON.stringify({ ...body, padding: "x".repeat(5_000) });
    const response = await handlers.POST(rawRequest(streamOf(raw), headers));

    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expectNothingReached();
  });

  it("refuses a declared oversize body (413)", async () => {
    await testApiHandler({
      appHandler: handlers,
      async test({ fetch }) {
        const response = await fetch(
          signed({ ...body, padding: "x".repeat(5_000) } as Record<string, unknown>),
        );

        expect(response.status).toBe(413);
      },
    });
    expectNothingReached();
  });

  it("refuses a correctly signed but invalid saleor_api_url (400) without reaching the APL", async () => {
    const invalid = { ...body, saleor_api_url: "not a url" };

    await testApiHandler({
      appHandler: handlers,
      async test({ fetch }) {
        const response = await fetch(signed(invalid));

        expect(response.status).toBe(400);
        expect(response.headers.get("cache-control")).toBe("no-store");
        await expect(response.json()).resolves.toStrictEqual({
          error: "saleor_api_url is invalid",
        });
      },
    });
    expect(mocks.verify).toHaveBeenCalledTimes(1);
    expect(mocks.aplGet).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it.each([
    ["a wrong secret", signed(body, { secret: "w".repeat(32) })],
    ["a stale timestamp", signed(body, { offset: -301 })],
    [
      "customer-close-readiness's signature",
      (() => {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = createHmac("sha256", SECRET)
          .update(`${timestamp}.customer-close-readiness:${USER}.${API}`)
          .digest("hex");

        return {
          ...signed(body),
          headers: {
            "content-type": "application/json",
            "x-opie-timestamp": timestamp,
            "x-opie-signature": `v1=${signature}`,
          },
        };
      })(),
    ],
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
    expect(mocks.close).not.toHaveBeenCalled();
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

  it.each([
    [
      "a Stripe error",
      Object.assign(new Error("No such customer: 'cus_123' (sentinel)"), {
        name: "StripeInvalidRequestError",
        code: "resource_missing_sentinel",
      }),
    ],
    [
      "a database error",
      Object.assign(new Error("connect to postgres://user:sentinel@db failed"), {
        name: "DatabaseError",
      }),
    ],
    [
      "a root config failure",
      // As getRootConfig fails on a malformed stored key: the cause carries the stored value.
      new AppConfigRepoError.FailureFetchingConfig("Root config failed: sentinel", {
        cause: new Error("Invalid restricted key sentinel_not_a_key"),
      }),
    ],
  ])("answers 502 for %s, logging only the error's class", async (_name, error) => {
    mocks.close.mockRejectedValue(error);
    await testApiHandler({
      appHandler: handlers,
      async test({ fetch }) {
        const response = await fetch(signed(body));

        expect(response.status).toBe(502);
        expect(response.headers.get("cache-control")).toBe("no-store");
        const text = await response.text();

        expect(JSON.parse(text)).toStrictEqual({ error: "Customer close failed" });
        expect(text).not.toContain("sentinel");
      },
    });
    expect(mocks.logger.warn).toHaveBeenCalledWith("Customer close failed", { error: error.name });
    const logged = JSON.stringify(
      Object.values(mocks.logger).flatMap((method) => method.mock.calls),
    );

    expect(logged).not.toContain("sentinel");
  });
});
