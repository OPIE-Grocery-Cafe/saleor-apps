import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createStripeWebhookSecret,
  type StripeWebhookSecret,
  StripeWebhookSecretValidationError,
} from "@/modules/stripe/stripe-webhook-secret";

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

describe("StripeWebhookSecret", () => {
  it("Creates from valid string", () => {
    const brandedString = createStripeWebhookSecret("whsec_XYZ")._unsafeUnwrap();

    expect(brandedString).toStrictEqual("whsec_XYZ");
  });
  it("rejects an unexpected prefix", () => {
    expect(createStripeWebhookSecret("unexpected_prefix_xyz")._unsafeUnwrapErr()).toBeInstanceOf(
      StripeWebhookSecretValidationError,
    );
  });

  it("Throws if empty value passed", () => {
    expect(createStripeWebhookSecret("")._unsafeUnwrapErr()).toBeInstanceOf(
      StripeWebhookSecretValidationError,
    );
  });

  it("Nominal typing works", () => {
    const fn = (v: StripeWebhookSecret) => v;

    // @ts-expect-error - should be error, only string must be accepted
    fn("whsec_XXX");

    expect(() => fn(createStripeWebhookSecret("whsec_XXX")._unsafeUnwrap())).not.toThrow();
  });
  describe("Sentry telemetry", () => {
    beforeEach(() => {
      vi.resetModules();
    });

    it("reports an unexpected format with a fixed message and no part of the value", async () => {
      const captureMessage = vi.mocked((await import("@sentry/nextjs")).captureMessage);
      const validator = await import("@/modules/stripe/stripe-webhook-secret");

      const result = validator.createStripeWebhookSecret(`${SENTINEL}_not_a_secret`);

      expect(result._unsafeUnwrapErr()).toBeInstanceOf(
        validator.StripeWebhookSecretValidationError,
      );

      expect(captureMessage).toHaveBeenCalledOnce();
      expect(captureMessage.mock.calls[0][0]).toBe(
        "Received unexpected Stripe Webhook Secret format",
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
