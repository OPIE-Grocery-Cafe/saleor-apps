import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createStripePublishableKey,
  StripePublishableKeyValidationError,
} from "./stripe-publishable-key";

/*
 * The unit setup imports these validators before this file runs, so the telemetry tests reload
 * them with resetModules to pick up this mock.
 */
vi.mock("@sentry/nextjs", () => ({ captureMessage: vi.fn() }));

const SENTINEL = "SENTINELabcd1234";

/** Every prefix of the sentinel of 4 or more characters, the shortest fragment a leak could carry. */
const sentinelFragments = Array.from({ length: SENTINEL.length - 3 }, (_, i) =>
  SENTINEL.slice(0, i + 4),
);

/** Runs each captureMessage scope callback against a scope that records every call made to it. */
function recordSentryCalls(captureMessage: ReturnType<typeof vi.fn>) {
  const scopeCalls: Record<"setExtra" | "setTag" | "setContext" | "setLevel", unknown[][]> = {
    setExtra: [],
    setTag: [],
    setContext: [],
    setLevel: [],
  };
  const scope = Object.fromEntries(
    Object.entries(scopeCalls).map(([name, calls]) => [
      name,
      (...args: unknown[]) => {
        calls.push(args);

        return scope;
      },
    ]),
  );

  for (const [, callback] of captureMessage.mock.calls) {
    if (typeof callback === "function") callback(scope as never);
  }

  return {
    scopeCalls,
    recorded: JSON.stringify([captureMessage.mock.calls, scopeCalls]),
  };
}

describe("StripePublishableKey", () => {
  describe("createFromUserInput", () => {
    it("should create instance for valid test key", () => {
      const result = createStripePublishableKey("pk_test_valid123");

      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBe("pk_test_valid123");
    });

    it("should create instance for valid live key", () => {
      const result = createStripePublishableKey("pk_live_valid456");

      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBe("pk_live_valid456");
    });

    it("should accepted potentially invalid key, even if format is not expected", () => {
      const result = createStripePublishableKey("invalid_key");

      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBe("invalid_key");
    });

    it("should return error if key is empty", () => {
      const result = createStripePublishableKey("");

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr()).toBeInstanceOf(StripePublishableKeyValidationError);
      expect(result._unsafeUnwrapErr().message).toMatchInlineSnapshot(`
        "ZodError: [
          {
            "code": "too_small",
            "minimum": 1,
            "type": "string",
            "inclusive": true,
            "exact": false,
            "message": "String must contain at least 1 character(s)",
            "path": []
          }
        ]"
      `);
    });
  });
  describe("Sentry telemetry", () => {
    beforeEach(() => {
      vi.resetModules();
    });

    it("reports an unexpected format with a fixed message and no part of the value", async () => {
      const captureMessage = vi.mocked((await import("@sentry/nextjs")).captureMessage);
      const validator = await import("./stripe-publishable-key");

      const result = validator.createStripePublishableKey(`${SENTINEL}_not_a_key`);

      expect(result.isOk()).toBe(true);

      expect(captureMessage).toHaveBeenCalledOnce();
      expect(captureMessage.mock.calls[0][0]).toBe(
        "Received unexpected Stripe publishable key format",
      );

      const { scopeCalls, recorded } = recordSentryCalls(captureMessage);

      expect(scopeCalls.setLevel).toStrictEqual([["warning"]]);
      expect(scopeCalls.setExtra).toStrictEqual([]);
      for (const fragment of sentinelFragments) {
        expect(recorded).not.toContain(fragment);
      }
    });
  });
});
