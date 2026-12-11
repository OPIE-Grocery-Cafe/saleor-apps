import { describe, expect, it } from "vitest";

import {
  AuthorizationFailureResult,
  ChargeFailureResult,
  sanitizePaymentFailureDetail,
} from "./failure-result";

const fullDetail = {
  type: "card_error",
  code: "card_declined",
  declineCode: "authentication_required",
  wallet: "google_pay",
  paymentMethodType: "card",
};

const fullMessage =
  "Payment intent failed (type card_error, code card_declined, decline authentication_required, wallet google_pay, method card)";

describe.each([
  { Result: AuthorizationFailureResult, result: "AUTHORIZATION_FAILURE", actions: ["CANCEL"] },
  { Result: ChargeFailureResult, result: "CHARGE_FAILURE", actions: ["CHARGE"] },
])("$result", ({ Result, result, actions }) => {
  it("keeps the plain message without detail", () => {
    const failure = new Result();

    expect(failure.message).toBe("Payment intent failed");
    expect(failure.result).toBe(result);
    expect(failure.actions).toStrictEqual(actions);
  });

  it("keeps the plain message when no detail value is usable", () => {
    expect(new Result({}).message).toBe("Payment intent failed");
    expect(new Result({ type: null, code: "Card Declined" }).message).toBe("Payment intent failed");
  });

  it("lists every code in order", () => {
    const failure = new Result(fullDetail);

    expect(failure.message).toBe(fullMessage);
    expect(failure.result).toBe(result);
    expect(failure.actions).toStrictEqual(actions);
  });

  it("lists only the codes present", () => {
    expect(new Result({ code: "expired_card", wallet: "apple_pay" }).message).toBe(
      "Payment intent failed (code expired_card, wallet apple_pay)",
    );
  });
});

describe("sanitizePaymentFailureDetail", () => {
  it("drops values that are not lowercase codes of 64 characters or fewer", () => {
    expect(
      sanitizePaymentFailureDetail({
        type: "card_error",
        code: "Your card was declined.",
        declineCode: "a".repeat(65),
        wallet: "",
        paymentMethodType: "pi_3UkvxoJnBBXuuAIo0zl7zeSW",
      }),
    ).toStrictEqual({ type: "card_error" });
  });

  it("keeps a code of exactly 64 characters", () => {
    expect(sanitizePaymentFailureDetail({ code: "a".repeat(64) })).toStrictEqual({
      code: "a".repeat(64),
    });
  });

  it("returns nothing for missing detail", () => {
    expect(sanitizePaymentFailureDetail(undefined)).toStrictEqual({});
  });
});
