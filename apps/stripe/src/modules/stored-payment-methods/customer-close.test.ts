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
    customers: { retrieve: vi.fn(), del: vi.fn(), listPaymentMethods: vi.fn().mockReturnValue([]) },
    paymentMethods: { detach: vi.fn(), retrieve: vi.fn() },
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
    accounts = { "primary-key": stripe };
    mockedAppConfigRepo.getRootConfig.mockResolvedValue(rootConfig("primary-key", "primary-key"));
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    vi.spyOn(customerRepo, "remove").mockResolvedValue();
    stripe.customers.retrieve.mockResolvedValue({ id: "cus_123", object: "customer" });
    stripe.customers.listPaymentMethods.mockReturnValue([{ id: "pm_1" }, { id: "pm_2" }]);
    stripe.paymentMethods.detach.mockImplementation(async (id: string) => ({ id, customer: null }));
    closer = new StoredPaymentCustomerCloser({
      appConfigRepo: mockedAppConfigRepo,
      customerRepo,
      createStripe: (key: StripeRestrictedKey) => accounts[key] as unknown as Stripe,
    });
  });

  it("detaches every saved payment method, keeps the customer and removes the mapping", async () => {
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
    expect(stripe.customers.listPaymentMethods).toHaveBeenCalledWith("cus_123", { limit: 100 });
    expect(stripe.paymentMethods.detach.mock.calls.map(([id]) => id)).toStrictEqual([
      "pm_1",
      "pm_2",
    ]);
    for (const [, , options] of stripe.paymentMethods.detach.mock.calls) {
      expect(options.idempotencyKey).toMatch(/^opie_[a-f0-9]{64}$/);
    }
    // The customer, with its payments, refunds and disputes, stays in Stripe.
    expect(stripe.customers.del).not.toHaveBeenCalled();
    expect(customerRepo.remove).toHaveBeenCalledTimes(1);
    expect(customerRepo.remove).toHaveBeenCalledWith(access, USER, "cus_123");
    // Two configurations of one account: Stripe is asked once.
    expect(stripe.customers.retrieve).toHaveBeenCalledTimes(1);
  });

  it("closes a customer with no saved payment methods, keeping it", async () => {
    stripe.customers.listPaymentMethods.mockReturnValue([]);

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({ status: "closed" });
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    expect(stripe.customers.del).not.toHaveBeenCalled();
    expect(customerRepo.remove).toHaveBeenCalledWith(access, USER, "cus_123");
  });

  it.each(["requires_capture", "processing", "requires_action"])(
    "holds while a PaymentIntent is %s, and changes nothing",
    async (status) => {
      stripe.paymentIntents.list.mockReturnValue([{ status: "succeeded" }, { status }]);

      await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
        status: "pending",
        reason: "payment_in_progress",
      });
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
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
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
      expect(customerRepo.remove).not.toHaveBeenCalled();
    },
  );

  it("answers no_customer without a mapping, and to a repeated call after closing", async () => {
    await closer.close(access, USER, REQUEST);
    vi.mocked(customerRepo.get).mockResolvedValue(null);

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
      status: "no_customer",
    });
    expect(stripe.paymentMethods.detach).toHaveBeenCalledTimes(2);
    expect(stripe.customers.retrieve).toHaveBeenCalledTimes(1);
  });

  it("answers no_customer for a customer already deleted in Stripe, and removes the mapping left behind", async () => {
    stripe.customers.retrieve.mockResolvedValue({ id: "cus_123", deleted: true });

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
      status: "no_customer",
    });
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    expect(customerRepo.remove).toHaveBeenCalledWith(access, USER, "cus_123");
  });

  it("finds the customer in whichever configured account holds it", async () => {
    const other = fakeStripe();

    accounts["other-key"] = other;
    mockedAppConfigRepo.getRootConfig.mockResolvedValue(rootConfig("primary-key", "other-key"));
    stripe.customers.retrieve.mockRejectedValue(missing());
    other.customers.retrieve.mockResolvedValue({ id: "cus_123", object: "customer" });
    other.customers.listPaymentMethods.mockReturnValue([{ id: "pm_9" }]);
    other.paymentMethods.detach.mockResolvedValue({ id: "pm_9", customer: null });

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({ status: "closed" });
    expect(other.paymentMethods.detach).toHaveBeenCalledWith("pm_9", undefined, expect.anything());
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
  });

  it("answers no_customer when no configured account knows the customer", async () => {
    stripe.customers.retrieve.mockRejectedValue(missing());

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
      status: "no_customer",
    });
    expect(customerRepo.remove).toHaveBeenCalledWith(access, USER, "cus_123");
  });

  it.each([
    ["detached from the customer", { id: "pm_1", customer: null }],
    ["moved to another customer", { id: "pm_1", customer: "cus_other" }],
  ])("closes when a payment method was %s since the list", async (_, current) => {
    stripe.paymentMethods.detach.mockRejectedValueOnce(
      Object.assign(new Error("not attached"), { type: "StripeInvalidRequestError" }),
    );
    stripe.paymentMethods.retrieve.mockResolvedValue(current);

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({ status: "closed" });
    expect(stripe.paymentMethods.detach).toHaveBeenCalledTimes(2);
    expect(customerRepo.remove).toHaveBeenCalledTimes(1);
  });

  it("closes when a payment method no longer exists at its detach", async () => {
    stripe.paymentMethods.detach.mockRejectedValueOnce(missing());
    stripe.paymentMethods.retrieve.mockRejectedValue(missing());

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({ status: "closed" });
  });

  it("fails, keeping the mapping, when a detach fails and the method is still attached", async () => {
    stripe.paymentMethods.detach.mockRejectedValue(
      Object.assign(new Error("Stripe is down"), { type: "StripeAPIError", code: "api_error" }),
    );
    stripe.paymentMethods.retrieve.mockResolvedValue({ id: "pm_1", customer: "cus_123" });

    await expect(closer.close(access, USER, REQUEST)).rejects.toThrow("Stripe is down");
    expect(stripe.paymentMethods.detach).toHaveBeenCalledTimes(1);
    expect(customerRepo.remove).not.toHaveBeenCalled();
  });

  it("fails, keeping the mapping, when Stripe fails", async () => {
    stripe.paymentIntents.list.mockImplementation(() => {
      throw Object.assign(new Error("Stripe is down"), { code: "api_error" });
    });

    await expect(closer.close(access, USER, REQUEST)).rejects.toThrow("Stripe is down");
    expect(customerRepo.remove).not.toHaveBeenCalled();
  });

  it("detaches on retry only what is still attached after a partial failure", async () => {
    stripe.paymentMethods.detach
      .mockResolvedValueOnce({ id: "pm_1", customer: null })
      .mockRejectedValueOnce(Object.assign(new Error("Stripe is down"), { code: "api_error" }));
    stripe.paymentMethods.retrieve.mockResolvedValue({ id: "pm_2", customer: "cus_123" });

    await expect(closer.close(access, USER, REQUEST)).rejects.toThrow("Stripe is down");
    expect(customerRepo.remove).not.toHaveBeenCalled();

    stripe.customers.listPaymentMethods.mockReturnValue([{ id: "pm_2" }]);

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({ status: "closed" });
    expect(stripe.paymentMethods.detach.mock.calls.map(([id]) => id)).toStrictEqual([
      "pm_1",
      "pm_2",
      "pm_2",
    ]);
    expect(customerRepo.remove).toHaveBeenCalledTimes(1);
  });

  it("uses one idempotency key per request and payment method", async () => {
    await closer.close(access, USER, REQUEST);
    await closer.close(access, USER, REQUEST);
    await closer.close(access, USER, "account-deletion:other:stripe");
    const keys = stripe.paymentMethods.detach.mock.calls.map(
      ([, , options]) => options.idempotencyKey,
    );

    // pm_1 and pm_2 of the first call, again for the repeat, then for the other request.
    expect(keys[0]).toBe(keys[2]);
    expect(keys[1]).toBe(keys[3]);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[4]).not.toBe(keys[0]);
  });

  describe("paging", () => {
    /** An auto-paging list whose pages arrive one after another, as Stripe's iterator yields them. */
    async function* pages<T>(...items: T[][]) {
      for (const page of items) {
        for (const item of page) yield item;
      }
    }

    async function* failingAfter<T>(items: T[]) {
      for (const item of items) yield item;
      throw Object.assign(new Error("Stripe is down"), { code: "api_error" });
    }

    it("holds for a requires_capture PaymentIntent on a later page", async () => {
      stripe.paymentIntents.list.mockReturnValue(
        pages(
          Array.from({ length: 100 }, () => ({ status: "succeeded" })),
          [{ status: "canceled" }, { status: "requires_capture" }],
        ),
      );

      await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
        status: "pending",
        reason: "payment_in_progress",
      });
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
      expect(customerRepo.remove).not.toHaveBeenCalled();
    });

    it("holds for an open dispute on a later charge", async () => {
      stripe.charges.list.mockReturnValue(
        pages(
          Array.from({ length: 100 }, (_, index) => ({ id: `ch_${index}`, disputed: false })),
          [
            { id: "ch_won", disputed: true },
            { id: "ch_open", disputed: true },
          ],
        ),
      );
      stripe.disputes.list.mockImplementation(({ charge }: { charge: string }) =>
        pages(charge === "ch_open" ? [{ status: "needs_response" }] : [{ status: "won" }]),
      );

      await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
        status: "pending",
        reason: "open_dispute",
      });
      expect(stripe.disputes.list).toHaveBeenCalledTimes(2);
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
      expect(customerRepo.remove).not.toHaveBeenCalled();
    });

    it("reads every page of saved payment methods before detaching any", async () => {
      const listed = Array.from({ length: 101 }, (_, index) => ({ id: `pm_${index}` }));
      let read = 0;

      stripe.customers.listPaymentMethods.mockReturnValue(
        (async function* () {
          for await (const method of pages(listed.slice(0, 100), listed.slice(100))) {
            read += 1;
            yield method;
          }
        })(),
      );
      stripe.paymentMethods.detach.mockImplementation(async (id: string) => {
        expect(read).toBe(101);

        return { id, customer: null };
      });

      await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
        status: "closed",
      });
      expect(stripe.paymentMethods.detach).toHaveBeenCalledTimes(101);
    });

    it.each(["paymentIntents", "charges", "disputes"] as const)(
      "fails, detaching nothing, when paging %s fails partway",
      async (list) => {
        stripe.charges.list.mockReturnValue([{ id: "ch_1", disputed: true }]);
        stripe[list].list.mockReturnValue(
          failingAfter(
            list === "charges" ? [{ id: "ch_1", disputed: false }] : [{ status: "won" }],
          ),
        );

        await expect(closer.close(access, USER, REQUEST)).rejects.toThrow("Stripe is down");
        expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
        expect(customerRepo.remove).not.toHaveBeenCalled();
      },
    );

    it("fails, detaching nothing, when paging saved payment methods fails partway", async () => {
      stripe.customers.listPaymentMethods.mockReturnValue(failingAfter([{ id: "pm_1" }]));

      await expect(closer.close(access, USER, REQUEST)).rejects.toThrow("Stripe is down");
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
      expect(customerRepo.remove).not.toHaveBeenCalled();
    });
  });

  it("closes on the retry after the methods were detached but removing the mapping failed", async () => {
    vi.mocked(customerRepo.remove).mockRejectedValueOnce(new Error("connection terminated"));

    await expect(closer.close(access, USER, REQUEST)).rejects.toThrow("connection terminated");
    expect(stripe.paymentMethods.detach).toHaveBeenCalledTimes(2);

    // Nothing is attached any more; the customer is still there.
    stripe.customers.listPaymentMethods.mockReturnValue([]);

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({ status: "closed" });
    expect(stripe.paymentMethods.detach).toHaveBeenCalledTimes(2);
    expect(customerRepo.remove).toHaveBeenCalledTimes(2);
    expect(customerRepo.remove).toHaveBeenLastCalledWith(access, USER, "cus_123");
  });

  it.each(["succeeded", "canceled", "requires_payment_method", "requires_confirmation"])(
    "closes with a %s PaymentIntent",
    async (status) => {
      stripe.paymentIntents.list.mockReturnValue([{ status }]);

      await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({
        status: "closed",
      });
      expect(customerRepo.remove).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["won", "lost", "warning_closed"])("closes with a %s dispute", async (status) => {
    stripe.charges.list.mockReturnValue([{ id: "ch_1", disputed: true }]);
    stripe.disputes.list.mockReturnValue([{ status }]);

    await expect(closer.close(access, USER, REQUEST)).resolves.toStrictEqual({ status: "closed" });
    expect(customerRepo.remove).toHaveBeenCalledTimes(1);
  });

  it("fails, changing nothing, for an installation with no Stripe configuration", async () => {
    mockedAppConfigRepo.getRootConfig.mockResolvedValue(rootConfig());

    await expect(closer.close(access, USER, REQUEST)).rejects.toThrow(
      "The installation has no Stripe configuration",
    );
    expect(stripe.customers.retrieve).not.toHaveBeenCalled();
    expect(customerRepo.remove).not.toHaveBeenCalled();
  });

  describe("readiness", () => {
    function expectNothingChanged() {
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
      expect(customerRepo.remove).not.toHaveBeenCalled();
    }

    it("answers clear when nothing is pending, and changes nothing", async () => {
      stripe.paymentIntents.list.mockReturnValue([{ status: "succeeded" }]);
      stripe.charges.list.mockReturnValue([{ id: "ch_1", disputed: true }]);
      stripe.disputes.list.mockReturnValue([{ status: "won" }]);

      await expect(closer.readiness(access, USER)).resolves.toStrictEqual({ status: "clear" });
      expectNothingChanged();
    });

    it("answers pending while a PaymentIntent is in progress", async () => {
      stripe.paymentIntents.list.mockReturnValue([{ status: "requires_capture" }]);

      await expect(closer.readiness(access, USER)).resolves.toStrictEqual({
        status: "pending",
        reason: "payment_in_progress",
      });
      expectNothingChanged();
    });

    it("answers pending while a dispute is open", async () => {
      stripe.charges.list.mockReturnValue([{ id: "ch_1", disputed: true }]);
      stripe.disputes.list.mockReturnValue([{ status: "needs_response" }]);

      await expect(closer.readiness(access, USER)).resolves.toStrictEqual({
        status: "pending",
        reason: "open_dispute",
      });
      expectNothingChanged();
    });

    it("answers no_customer without a mapping", async () => {
      vi.mocked(customerRepo.get).mockResolvedValue(null);

      await expect(closer.readiness(access, USER)).resolves.toStrictEqual({
        status: "no_customer",
      });
      expect(stripe.customers.retrieve).not.toHaveBeenCalled();
    });

    it("answers no_customer for a customer Stripe no longer has, leaving the mapping for close", async () => {
      stripe.customers.retrieve.mockRejectedValue(missing());

      await expect(closer.readiness(access, USER)).resolves.toStrictEqual({
        status: "no_customer",
      });
      expectNothingChanged();
    });

    it("fails, changing nothing, when Stripe fails", async () => {
      stripe.paymentIntents.list.mockImplementation(() => {
        throw Object.assign(new Error("Stripe is down"), { code: "api_error" });
      });

      await expect(closer.readiness(access, USER)).rejects.toThrow("Stripe is down");
      expectNothingChanged();
    });
  });
});
