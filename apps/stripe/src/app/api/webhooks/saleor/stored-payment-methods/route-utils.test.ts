import { captureException } from "@sentry/nextjs";
import { describe, expect, it, vi } from "vitest";

import { webhookFailure } from "./route-utils";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

describe("webhookFailure", () => {
  /*
   * The list webhook answers Saleor this way when the saved-card list rejects. Saleor 3.23 drops a
   * failed LIST_STORED_PAYMENT_METHODS answer and returns an empty list to the client.
   */
  it.each(["Stripe returned a malformed card", "Stripe returned a card of another customer"])(
    "answers HTTP 500 with the error's message and reports it: %s",
    async (message) => {
      const error = new Error(message);

      const response = webhookFailure(error);

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toStrictEqual({ error: message });
      expect(captureException).toHaveBeenCalledWith(error);
    },
  );

  it("answers HTTP 500 with a generic message for a thrown value that is not an Error", async () => {
    const response = webhookFailure("not an error");

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({
      error: "Stored payment method request failed",
    });
    expect(captureException).toHaveBeenCalledWith("not an error");
  });
});
