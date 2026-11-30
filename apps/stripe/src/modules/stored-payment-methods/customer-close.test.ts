import { ok } from "neverthrow";
import type { Pool } from "pg";
import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mockedAppConfigRepo } from "@/__tests__/mocks/app-config-repo";
import { mockedSaleorAppId } from "@/__tests__/mocks/constants";
import { mockedSaleorApiUrl } from "@/__tests__/mocks/saleor-api-url";
import { AppRootConfig } from "@/modules/app-config/domain/app-root-config";
import { type StripeConfig } from "@/modules/app-config/domain/stripe-config";
import { type StripeRestrictedKey } from "@/modules/stripe/stripe-restricted-key";

import { StoredPaymentCustomerCloser } from "./customer-close";
import { StoredPaymentCustomerRepo } from "./customer-repo";

const access = { saleorApiUrl: mockedSaleorApiUrl, appId: mockedSaleorAppId };
const USER = "VXNlcjo0Mg==";
const REQUEST = "account-deletion:7f3a:stripe";

function fakeStripe() {
  return {
    customers: { retrieve: vi.fn(), del: vi.fn() },
    paymentIntents: { list: vi.fn().mockReturnValue([]) },
    charges: { list: vi.fn().mockReturnValue([]) },
    disputes: { list: vi.fn().mockReturnValue([]) },
  };
}

function missing() {
  return Object.assign(new Error("No such customer"), { code: "resource_missing" });
}

function rootConfig(...keys: string[]) {
  return ok(
    new AppRootConfig(
      {},
      Object.fromEntries(
        keys.map((key, index) => [
          `config-${index}`,
          { restrictedKey: key } as unknown as StripeConfig,
        ]),
      ),
    ),
  );
}

describe("StoredPaymentCustomerCloser", () => {
  const customerRepo = new StoredPaymentCustomerRepo({} as Pool);
  let accounts: Record<string, ReturnType<typeof fakeStripe>>;
  let stripe: ReturnType<typeof fakeStripe>;
  let closer: StoredPaymentCustomerCloser;

  beforeEach(() => {
    stripe = fakeStripe();
    accounts = { rk_test_primary: stripe };
    mockedAppConfigRepo.getRootConfig.mockResolvedValue(
      rootConfig("rk_test_primary", "rk_test_primary"),
    );
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    vi.spyOn(customerRepo, "remove").mockResolvedValue();
    stripe.customers.retrieve.mockResolvedValue({ id: "cus_123", object: "customer" });
    stripe.customers.del.mockResolvedValue({ id: "cus_123", deleted: true });
    closer = new StoredPaymentCustomerCloser({
      appConfigRepo: mockedAppConfigRepo,
      customerRepo,
      createStripe: (key: StripeRestrictedKey) => accounts[key] as unknown as Stripe,
    });
  });

  it("deletes the Stripe customer and its mapping when nothing is pending", async () => {
    stripe.paymentIntents.list.mockReturnValue([
      { status: "succeeded" },
      { status: "canceled" },
      { status: "requires_payment_method" },
    ]);
    stripe.charges.list.mockReturnValue([
      { id: "ch_1", disputed: false },
      { id: "ch_2", disputed: true },
    ]);
    stripe.disputes.list.mockReturnValue([{ status: "won" }, { status: "lost" }]);

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({ status: "closed" });

    expect(stripe.paymentIntents.list).toHaveBeenCalledWith({ customer: "cus_123", limit: 100 });
    expect(stripe.charges.list).toHaveBeenCalledWith({ customer: "cus_123", limit: 100 });
    // Only a disputed charge's disputes are read.
    expect(stripe.disputes.list).toHaveBeenCalledTimes(1);
    expect(stripe.disputes.list).toHaveBeenCalledWith({ charge: "ch_2", limit: 100 });
    expect(stripe.customers.del).toHaveBeenCalledWith("cus_123", {
      idempotencyKey: expect.stringMatching(/^opie_[a-f0-9]{64}$/),
    });
    expect(customerRepo.remove).toHaveBeenCalledWith(access, USER, "cus_123");
    // Two configurations of one account: Stripe is asked once.
    expect(stripe.customers.retrieve).toHaveBeenCalledTimes(1);
  });

  it.each(["requires_capture", "processing", "requires_action"])(
    "holds while a PaymentIntent is %s, and changes nothing",
    async (status) => {
      stripe.paymentIntents.list.mockReturnValue([{ status: "succeeded" }, { status }]);

      await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
        status: "pending",
        reason: "payment_in_progress",
      });
      expect(stripe.customers.del).not.toHaveBeenCalled();
      expect(customerRepo.remove).not.toHaveBeenCalled();
    },
  );

  it.each(["needs_response", "under_review", "warning_needs_response", "warning_under_review"])(
    "holds while a dispute is %s, and changes nothing",
    async (status) => {
      stripe.charges.list.mockReturnValue([{ id: "ch_1", disputed: true }]);
      stripe.disputes.list.mockReturnValue([{ status: "won" }, { status }]);

      await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
        status: "pending",
        reason: "open_dispute",
      });
      expect(stripe.customers.del).not.toHaveBeenCalled();
      expect(customerRepo.remove).not.toHaveBeenCalled();
    },
  );

  it("answers no_customer without a mapping, and to a repeated call after closing", async () => {
    await closer.close(access, USER, REQUEST);
    vi.mocked(customerRepo.get).mockResolvedValue(null);

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
      status: "no_customer",
    });
    expect(stripe.customers.del).toHaveBeenCalledTimes(1);
    expect(stripe.customers.retrieve).toHaveBeenCalledTimes(1);
  });

  it("answers no_customer for a customer Stripe already deleted, and removes the mapping left behind", async () => {
    stripe.customers.retrieve.mockResolvedValue({ id: "cus_123", deleted: true });

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
      status: "no_customer",
    });
    expect(stripe.customers.del).not.toHaveBeenCalled();
    expect(customerRepo.remove).toHaveBeenCalledWith(access, USER, "cus_123");
  });

  it("finds the customer in whichever configured account holds it", async () => {
    const other = fakeStripe();

    accounts.rk_test_other = other;
    mockedAppConfigRepo.getRootConfig.mockResolvedValue(
      rootConfig("rk_test_primary", "rk_test_other"),
    );
    stripe.customers.retrieve.mockRejectedValue(missing());
    other.customers.retrieve.mockResolvedValue({ id: "cus_123", object: "customer" });
    other.customers.del.mockResolvedValue({ id: "cus_123", deleted: true });

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({ status: "closed" });
    expect(other.customers.del).toHaveBeenCalled();
    expect(stripe.customers.del).not.toHaveBeenCalled();
  });

  it("answers no_customer when no configured account knows the customer", async () => {
    stripe.customers.retrieve.mockRejectedValue(missing());

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
      status: "no_customer",
    });
    expect(customerRepo.remove).toHaveBeenCalledWith(access, USER, "cus_123");
  });

  it("closes when the customer was deleted between the checks and the delete", async () => {
    stripe.customers.del.mockRejectedValue(missing());

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({ status: "closed" });
    expect(customerRepo.remove).toHaveBeenCalled();
  });

  it("fails, keeping the mapping, when Stripe fails", async () => {
    stripe.paymentIntents.list.mockImplementation(() => {
      throw Object.assign(new Error("Stripe is down"), { code: "api_error" });
    });

    await expect(closer.close(access, USER, REQUEST)).rejects.toThrow("Stripe is down");
    expect(customerRepo.remove).not.toHaveBeenCalled();
  });

  it("uses one idempotency key per request", async () => {
    await closer.close(access, USER, REQUEST);
    await closer.close(access, USER, REQUEST);
    await closer.close(access, USER, "account-deletion:other:stripe");
    const keys = stripe.customers.del.mock.calls.map(([, options]) => options.idempotencyKey);

    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});
