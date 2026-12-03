import type { IEncryptor } from "@saleor/apps-shared/encryptor";
import type { Pool } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mockedSaleorAppId } from "@/__tests__/mocks/constants";
import { mockedStripeConfig } from "@/__tests__/mocks/mock-stripe-config";
import { mockedSaleorApiUrl } from "@/__tests__/mocks/saleor-api-url";

import { PostgresAppConfigRepo } from "./postgres-app-config-repo";

const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));

vi.mock("@/lib/logger", () => ({ createLogger: () => logger }));
vi.mock("@sentry/nextjs", () => ({ captureMessage: vi.fn() }));

const encryptor: IEncryptor = {
  encrypt: (value) => `encrypted:${value}`,
  decrypt: (value) => value.replace(/^encrypted:/, ""),
};

describe("PostgresAppConfigRepo", () => {
  it("logs only the error's class when the root config cannot be read", async () => {
    const failure = new TypeError("connect to postgres://user:sentinel-secret@db failed");
    const query = vi.fn().mockRejectedValue(failure);
    const repo = new PostgresAppConfigRepo({ query } as unknown as Pool, encryptor);

    const result = await repo.getRootConfig({
      appId: mockedSaleorAppId,
      saleorApiUrl: mockedSaleorApiUrl,
    });

    expect(result.isErr()).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to fetch Stripe root config from PostgreSQL",
      {
        error: "TypeError",
      },
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("sentinel-secret");
  });

  describe("with malformed stored credentials", () => {
    const SENTINEL = "SENTINELabcd1234";

    beforeEach(() => {
      // The unit setup imports the key validators first; reload them so they use the Sentry mock.
      vi.resetModules();
    });

    it("fails without sending any part of the credentials to the logger or Sentry", async () => {
      const captureMessage = vi.mocked((await import("@sentry/nextjs")).captureMessage);
      const { AppConfigRepoError } = await import(
        "@/modules/app-config/repositories/app-config-repo"
      );
      const { PostgresAppConfigRepo: Repo } = await import("./postgres-app-config-repo");
      const query = vi
        .fn()
        .mockResolvedValueOnce({ rows: [{ id: "installation-id" }] })
        .mockResolvedValueOnce({
          rows: [
            {
              configuration_id: "config-id",
              name: "config-name",
              publishable_key: "pk_test_synthetic",
              restricted_key_ciphertext: `encrypted:${SENTINEL}_restricted`,
              stripe_webhook_id: "wh_synthetic",
              webhook_secret_ciphertext: `encrypted:${SENTINEL}_webhook`,
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] });
      const repo = new Repo({ query } as unknown as Pool, encryptor);

      const result = await repo.getRootConfig({
        appId: mockedSaleorAppId,
        saleorApiUrl: mockedSaleorApiUrl,
      });

      expect(result._unsafeUnwrapErr()).toBeInstanceOf(AppConfigRepoError.FailureFetchingConfig);
      expect(logger.error).toHaveBeenCalledWith(
        "Failed to fetch Stripe root config from PostgreSQL",
        { error: expect.any(String) },
      );
      expect(captureMessage.mock.calls.map(([message]) => message)).toStrictEqual([
        "Received unexpected Stripe restricted key format",
        "Received unexpected Stripe Webhook Secret format",
      ]);

      const scopeCalls: unknown[][] = [];
      const scope = new Proxy(
        {},
        {
          get:
            (_target, method) =>
            (...args: unknown[]) => {
              scopeCalls.push([method, ...args]);

              return scope;
            },
        },
      );

      for (const [, callback] of captureMessage.mock.calls) {
        if (typeof callback === "function") callback(scope as never);
      }

      expect(scopeCalls).toStrictEqual([
        ["setLevel", "warning"],
        ["setLevel", "warning"],
      ]);

      const recorded = JSON.stringify([
        logger.error.mock.calls,
        logger.warn.mock.calls,
        logger.info.mock.calls,
        logger.debug.mock.calls,
        captureMessage.mock.calls,
        scopeCalls,
      ]);

      for (let length = 4; length <= SENTINEL.length; length++) {
        expect(recorded).not.toContain(SENTINEL.slice(0, length));
      }
    });
  });

  it("encrypts Stripe secrets before saving configuration", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ id: "installation-id" }] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] });
    const repo = new PostgresAppConfigRepo({ query } as unknown as Pool, encryptor);

    const result = await repo.saveStripeConfig({
      appId: mockedSaleorAppId,
      saleorApiUrl: mockedSaleorApiUrl,
      config: mockedStripeConfig,
    });

    expect(result.isOk()).toBe(true);
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining("INSERT INTO stripe.configurations"),
      expect.arrayContaining([
        `encrypted:${mockedStripeConfig.restrictedKey}`,
        `encrypted:${mockedStripeConfig.webhookSecret}`,
      ]),
    );
  });

  it("clears mappings and deletes configuration in one transaction", async () => {
    const client = {
      query: vi.fn().mockResolvedValue({ rowCount: 1, rows: [] }),
      release: vi.fn(),
    };
    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [{ id: "installation-id" }] }),
      connect: vi.fn().mockResolvedValue(client),
    } as unknown as Pool;
    const repo = new PostgresAppConfigRepo(pool, encryptor);

    const result = await repo.removeConfig(
      { appId: mockedSaleorAppId, saleorApiUrl: mockedSaleorApiUrl },
      { configId: mockedStripeConfig.id },
    );

    expect(result.isOk()).toBe(true);
    expect(client.query.mock.calls.map(([sql]) => sql.trim().split(/\s+/)[0])).toStrictEqual([
      "BEGIN",
      "UPDATE",
      "DELETE",
      "COMMIT",
    ]);
    expect(client.release).toHaveBeenCalledOnce();
  });
});
