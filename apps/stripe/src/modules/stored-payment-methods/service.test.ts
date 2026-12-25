import type { Pool } from "pg";
import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mockedAppConfigRepo } from "@/__tests__/mocks/app-config-repo";
import { mockedSaleorAppId } from "@/__tests__/mocks/constants";
import { mockedSaleorApiUrl } from "@/__tests__/mocks/saleor-api-url";
import { StripeClient } from "@/modules/stripe/stripe-client";

import { StoredPaymentCustomerRepo } from "./customer-repo";
import {
  isUsablePaymentMethodId,
  StoredPaymentMethodsService,
  StoredPaymentMethodUnavailableError,
} from "./service";

/** A card as Stripe lists it on cus_123; `card` fields may be overridden. */
const listed = (
  id: string,
  created: number,
  card: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  object: "payment_method",
  type: "card",
  customer: "cus_123",
  created,
  card: { brand: "visa", last4: "4242", exp_month: 8, exp_year: 2030, ...card },
});

describe("StoredPaymentMethodsService", () => {
  const customerRepo = new StoredPaymentCustomerRepo({} as Pool);
  const stripe = {
    customers: { create: vi.fn() },
    setupIntents: { create: vi.fn(), retrieve: vi.fn() },
    paymentMethods: { list: vi.fn(), retrieve: vi.fn(), detach: vi.fn() },
  };
  const context = {
    saleorApiUrl: mockedSaleorApiUrl,
    appId: mockedSaleorAppId,
    channelId: "Q2hhbm5lbDox",
    user: { id: "VXNlcjox", email: "shopper@example.com" },
  };

  beforeEach(() => {
    vi.spyOn(StripeClient, "createFromRestrictedKey").mockReturnValue({
      nativeClient: stripe as unknown as Stripe,
    } as StripeClient);
  });

  it("requires explicit consent and creates a customer-scoped card SetupIntent", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue(null);
    vi.spyOn(customerRepo, "put").mockResolvedValue();
    stripe.customers.create.mockResolvedValue({ id: "cus_123" });
    stripe.setupIntents.create.mockResolvedValue({ id: "seti_123", client_secret: "seti_secret" });
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    await expect(service.initializeMethod({ ...context, data: {} })).resolves.toStrictEqual({
      result: "FAILED_TO_TOKENIZE",
      error: "Explicit saved-payment consent is required",
    });
    const result = await service.initializeMethod({
      ...context,
      issuedAt: "2026-08-11T12:00:00Z",
      data: { savePaymentMethodConsent: true },
    });

    expect(result).toMatchObject({
      id: "seti_123",
      result: "ADDITIONAL_ACTION_REQUIRED",
      data: { clientSecret: "seti_secret" },
    });
    expect(stripe.setupIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({ customer: "cus_123", payment_method_types: ["card"] }),
      expect.objectContaining({ idempotencyKey: expect.stringMatching(/^opie_/) }),
    );
  });

  describe("starting a card setup", () => {
    const consented = { ...context, data: { savePaymentMethodConsent: true } };
    const issuedAt = "2026-08-11T12:00:00Z";

    beforeEach(() => {
      vi.spyOn(customerRepo, "get").mockResolvedValue(null);
      vi.spyOn(customerRepo, "put").mockResolvedValue();
      stripe.customers.create.mockReset().mockResolvedValue({ id: "cus_123" });
      stripe.setupIntents.create
        .mockReset()
        .mockResolvedValue({ id: "seti_123", client_secret: "seti_secret" });
    });

    it.each([
      ["missing", undefined],
      ["null", null],
      ["empty", ""],
      ["blank", "   "],
      ["not a date", "not-a-date"],
    ])("refuses a setup whose issuedAt is %s before touching Stripe", async (_name, value) => {
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        service.initializeMethod({ ...consented, issuedAt: value as string | null | undefined }),
      ).resolves.toStrictEqual({
        result: "FAILED_TO_TOKENIZE",
        error: "Saleor sent no issuance time for this card setup",
      });
      expect(stripe.customers.create).not.toHaveBeenCalled();
      expect(stripe.setupIntents.create).not.toHaveBeenCalled();
      expect(customerRepo.get).not.toHaveBeenCalled();
    });

    it("asks for consent before it looks at the issuance time", async () => {
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(service.initializeMethod({ ...context, data: {} })).resolves.toStrictEqual({
        result: "FAILED_TO_TOKENIZE",
        error: "Explicit saved-payment consent is required",
      });
    });

    it("sends the same key and parameters when Saleor repeats a setup", async () => {
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await service.initializeMethod({ ...consented, issuedAt });
      await service.initializeMethod({ ...consented, issuedAt });

      expect(stripe.setupIntents.create).toHaveBeenCalledTimes(2);
      const [first, second] = stripe.setupIntents.create.mock.calls;

      expect(first![1].idempotencyKey).toMatch(/^opie_/);
      expect(second![1]).toStrictEqual(first![1]);
      expect(second![0]).toStrictEqual(first![0]);
      expect(first![0].metadata.consent_recorded_at).toBe(issuedAt);
    });

    it("sends a different key for a different issuance time", async () => {
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await service.initializeMethod({ ...consented, issuedAt });
      await service.initializeMethod({ ...consented, issuedAt: "2026-08-11T12:00:01Z" });

      const [first, second] = stripe.setupIntents.create.mock.calls;

      expect(second![1].idempotencyKey).not.toBe(first![1].idempotencyKey);
    });
  });

  describe("finishing a card setup", () => {
    it.each([
      ["requires_payment_method", "FAILED_TO_TOKENIZE"],
      ["canceled", "FAILED_TO_TOKENIZE"],
      ["processing", "PENDING"],
    ])("answers %s as %s", async (status, result) => {
      vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
      stripe.setupIntents.retrieve.mockResolvedValue({
        id: "seti_123",
        customer: "cus_123",
        status,
        payment_method: null,
      });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        service.processMethod({ ...context, setupIntentId: "seti_123" }),
      ).resolves.toMatchObject({ result });
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    });
  });

  it("returns only display-safe card fields", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    stripe.paymentMethods.list.mockResolvedValue({
      data: [listed("pm_123", 100, { brand: "visa", last4: "4242", exp_month: 8, exp_year: 2030 })],
      has_more: false,
    });
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    await expect(service.list(context)).resolves.toStrictEqual({
      paymentMethods: [
        {
          id: "pm_123",
          supportedPaymentFlows: ["INTERACTIVE"],
          type: "Credit Card",
          name: "visa •••• 4242",
          creditCardInfo: { brand: "visa", lastDigits: "4242", expMonth: 8, expYear: 2030 },
        },
      ],
    });
  });

  it("resolves an owned saved card to the mapped Stripe customer without creating a customer", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    stripe.paymentMethods.retrieve.mockResolvedValue({
      id: "pm_owned",
      type: "card",
      card: { last4: "4242" },
      customer: "cus_123",
    });
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    await expect(
      service.resolveForPayment({ ...context, paymentMethodId: "pm_owned" }),
    ).resolves.toStrictEqual({ customer: "cus_123", paymentMethod: "pm_owned" });
    expect(stripe.customers.create).not.toHaveBeenCalled();
  });

  it.each([null, "cus_other", { id: "cus_other" }])(
    "rejects a detached or foreign saved card",
    async (customer) => {
      vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
      stripe.paymentMethods.retrieve.mockResolvedValue({
        id: "pm_other",
        type: "card",
        card: { last4: "4242" },
        customer,
      });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        service.resolveForPayment({ ...context, paymentMethodId: "pm_other" }),
      ).rejects.toBeInstanceOf(StoredPaymentMethodUnavailableError);
    },
  );

  it("refuses a card Stripe doesn't have, and rethrows any other Stripe error", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    stripe.paymentMethods.retrieve.mockRejectedValueOnce(
      Object.assign(new Error("No such PaymentMethod"), { code: "resource_missing" }),
    );
    await expect(
      service.resolveForPayment({ ...context, paymentMethodId: "pm_gone" }),
    ).rejects.toBeInstanceOf(StoredPaymentMethodUnavailableError);
    stripe.paymentMethods.retrieve.mockRejectedValueOnce(
      Object.assign(new Error("Connection reset"), { type: "StripeConnectionError" }),
    );
    const transport = await service
      .resolveForPayment({ ...context, paymentMethodId: "pm_owned" })
      .catch((error: unknown) => error);

    expect(transport).not.toBeInstanceOf(StoredPaymentMethodUnavailableError);
    expect(transport).toMatchObject({ message: "Connection reset" });
  });

  it("refuses a method of the customer that isn't a card", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    stripe.paymentMethods.retrieve.mockResolvedValue({
      id: "pm_bank",
      type: "us_bank_account",
      customer: "cus_123",
    });
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    await expect(
      service.resolveForPayment({ ...context, paymentMethodId: "pm_bank" }),
    ).rejects.toThrow("The payment method isn't a card");
  });

  it("rejects a customer without a saved-payment mapping", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue(null);
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    await expect(
      service.resolveForPayment({ ...context, paymentMethodId: "pm_owned" }),
    ).rejects.toThrow("The customer has no Stripe customer");
    expect(stripe.paymentMethods.retrieve).not.toHaveBeenCalled();
  });

  it("refuses to detach a payment method owned by another Stripe customer", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    stripe.paymentMethods.retrieve.mockResolvedValue({ id: "pm_other", customer: "cus_other" });
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    await expect(
      service.remove({ ...context, paymentMethodId: "pm_other" }),
    ).resolves.toStrictEqual({
      result: "FAILED_TO_DELETE",
      error: "Payment method customer mismatch",
    });
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
  });

  it("finalizes only a succeeded SetupIntent for the mapped customer", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    stripe.setupIntents.retrieve.mockResolvedValue({
      id: "seti_123",
      customer: "cus_123",
      status: "succeeded",
      payment_method: "pm_123",
    });
    stripe.paymentMethods.retrieve.mockResolvedValue(
      listed("pm_123", 100, { fingerprint: "fp_visa" }),
    );
    stripe.paymentMethods.list.mockResolvedValue({
      data: [listed("pm_123", 100, { fingerprint: "fp_visa" })],
      has_more: false,
    });
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    await expect(
      service.processMethod({ ...context, setupIntentId: "seti_123" }),
    ).resolves.toStrictEqual({
      id: "pm_123",
      result: "SUCCESSFULLY_TOKENIZED",
    });
  });

  it("throws and detaches nothing when Stripe answers another SetupIntent", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    stripe.setupIntents.retrieve.mockResolvedValue({
      id: "seti_B",
      customer: "cus_123",
      status: "succeeded",
      payment_method: "pm_123",
    });
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    await expect(service.processMethod({ ...context, setupIntentId: "seti_123" })).rejects.toThrow(
      "Stripe returned a different SetupIntent",
    );
    expect(stripe.paymentMethods.list).not.toHaveBeenCalled();
    expect(stripe.paymentMethods.retrieve).not.toHaveBeenCalled();
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
  });

  it("keeps the newly saved card and detaches earlier copies of the same card", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    stripe.setupIntents.retrieve.mockResolvedValue({
      id: "seti_456",
      customer: "cus_123",
      status: "succeeded",
      payment_method: "pm_new",
    });
    stripe.paymentMethods.retrieve.mockResolvedValue(
      listed("pm_new", 300, { fingerprint: "fp_visa", last4: "4242" }),
    );
    stripe.paymentMethods.list.mockResolvedValue({
      data: [
        listed("pm_new", 300, { fingerprint: "fp_visa", last4: "4242" }),
        listed("pm_other", 200, { fingerprint: "fp_mastercard", last4: "4444" }),
        listed("pm_old", 100, { fingerprint: "fp_visa", last4: "4242" }),
      ],
      has_more: false,
    });
    stripe.paymentMethods.detach.mockReset().mockResolvedValue({ id: "pm_old" });
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    await expect(
      service.processMethod({ ...context, setupIntentId: "seti_456" }),
    ).resolves.toStrictEqual({ id: "pm_new", result: "SUCCESSFULLY_TOKENIZED" });
    expect(stripe.paymentMethods.list).toHaveBeenCalledWith({
      customer: "cus_123",
      type: "card",
      limit: 100,
    });
    expect(stripe.paymentMethods.detach).toHaveBeenCalledTimes(1);
    expect(stripe.paymentMethods.detach).toHaveBeenCalledWith("pm_old");
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalledWith("pm_new");
  });

  it("keeps a later copy saved at the same time, and reports a replaced card as not saved", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    stripe.setupIntents.retrieve.mockResolvedValue({
      id: "seti_first",
      customer: "cus_123",
      status: "succeeded",
      payment_method: "pm_first",
    });
    stripe.paymentMethods.retrieve.mockResolvedValue(
      listed("pm_first", 100, { fingerprint: "fp_visa" }),
    );
    // Another save of the same card finished in between: its copy is newer.
    stripe.paymentMethods.list.mockResolvedValue({
      data: [
        listed("pm_second", 200, { fingerprint: "fp_visa" }),
        listed("pm_first", 100, { fingerprint: "fp_visa" }),
      ],
      has_more: false,
    });
    stripe.paymentMethods.detach.mockReset();
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    await expect(
      service.processMethod({ ...context, setupIntentId: "seti_first" }),
    ).resolves.toStrictEqual({ id: "pm_first", result: "SUCCESSFULLY_TOKENIZED" });
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    // Processed again after the newer save detached it.
    stripe.paymentMethods.retrieve.mockResolvedValue({
      id: "pm_first",
      customer: null,
      created: 100,
      card: { fingerprint: "fp_visa" },
    });
    await expect(
      service.processMethod({ ...context, setupIntentId: "seti_first" }),
    ).resolves.toStrictEqual({
      result: "FAILED_TO_TOKENIZE",
      error: "This card is no longer saved",
    });
  });

  it("answers FAILED_TO_TOKENIZE when Stripe no longer has the just-saved card", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    stripe.setupIntents.retrieve.mockResolvedValue({
      id: "seti_gone",
      customer: "cus_123",
      status: "succeeded",
      payment_method: "pm_gone",
    });
    stripe.paymentMethods.retrieve
      .mockReset()
      .mockRejectedValue(
        Object.assign(new Error("No such PaymentMethod"), { code: "resource_missing" }),
      );
    stripe.paymentMethods.list.mockReset();
    stripe.paymentMethods.detach.mockReset();
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    await expect(
      service.processMethod({ ...context, setupIntentId: "seti_gone" }),
    ).resolves.toStrictEqual({
      result: "FAILED_TO_TOKENIZE",
      error: "This card is no longer saved",
    });
    expect(stripe.paymentMethods.list).not.toHaveBeenCalled();
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
  });

  it("still reports the saved card when the earlier copies cannot be cleaned up", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    stripe.setupIntents.retrieve.mockResolvedValue({
      id: "seti_789",
      customer: "cus_123",
      status: "succeeded",
      payment_method: "pm_new",
    });
    stripe.paymentMethods.retrieve.mockResolvedValue(
      listed("pm_new", 300, { fingerprint: "fp_visa" }),
    );
    stripe.paymentMethods.list.mockRejectedValueOnce(new Error("Stripe unavailable"));
    stripe.paymentMethods.detach.mockReset();
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    await expect(
      service.processMethod({ ...context, setupIntentId: "seti_789" }),
    ).resolves.toStrictEqual({ id: "pm_new", result: "SUCCESSFULLY_TOKENIZED" });
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
  });

  describe("reading every page of saved cards", () => {
    const card = (index: number, fingerprint = `fp_${index}`) =>
      listed(`pm_${String(index).padStart(3, "0")}`, index, { fingerprint });
    const cards = Array.from({ length: 150 }, (_, index) => card(index + 1));
    const pageOne = { data: cards.slice(0, 100), has_more: true };
    const pageTwo = { data: cards.slice(100), has_more: false };

    const newCard = () => listed("pm_new", 1000, { fingerprint: "fp_dup" });
    const savedNewCard = () => {
      vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
      stripe.setupIntents.retrieve.mockResolvedValue({
        id: "seti_new",
        customer: "cus_123",
        status: "succeeded",
        payment_method: "pm_new",
      });
      stripe.paymentMethods.retrieve.mockResolvedValue(newCard());
    };

    it("accepts exactly the payment method IDs the storefront's checkout accepts", () => {
      expect(isUsablePaymentMethodId("pm_1Abc")).toBe(true);
      expect(isUsablePaymentMethodId(`pm_${"a".repeat(200)}`)).toBe(true);
      for (const value of [
        "pm_",
        `pm_${"a".repeat(201)}`,
        "pm_1-2",
        "card_1",
        "src_1",
        "PM_1",
        "",
        " pm_1",
        null,
        1,
      ]) {
        expect(isUsablePaymentMethodId(value)).toBe(false);
      }
    });

    it.each(["pm_", "pi_151", "pm_42-01", `pm_${"a".repeat(297)}`, " \t "])(
      "detaches nothing when the card just saved has the unusable ID %j",
      async (id) => {
        vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
        stripe.setupIntents.retrieve.mockResolvedValue({
          id: "seti_bad",
          customer: "cus_123",
          status: "succeeded",
          payment_method: id,
        });
        const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

        await expect(
          service.processMethod({ ...context, setupIntentId: "seti_bad" }),
        ).resolves.toStrictEqual({ id, result: "SUCCESSFULLY_TOKENIZED" });
        expect(stripe.paymentMethods.retrieve).not.toHaveBeenCalled();
        expect(stripe.paymentMethods.list).not.toHaveBeenCalled();
        expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
      },
    );

    it("detaches nothing when retrieving the just-saved card returns an unusable ID", async () => {
      savedNewCard();
      stripe.paymentMethods.retrieve.mockResolvedValueOnce(
        listed("pm_", 1000, { fingerprint: "fp_dup" }),
      );
      stripe.paymentMethods.list.mockResolvedValue({ data: [card(1, "fp_dup")], has_more: false });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        service.processMethod({ ...context, setupIntentId: "seti_new" }),
      ).resolves.toStrictEqual({ id: "pm_new", result: "SUCCESSFULLY_TOKENIZED" });
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    });

    it("lists all 150 cards over two pages", async () => {
      vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
      stripe.paymentMethods.list.mockResolvedValueOnce(pageOne).mockResolvedValueOnce(pageTwo);
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      const { paymentMethods } = await service.list(context);

      expect(paymentMethods.map((method) => method.id)).toStrictEqual(
        cards.map((method) => method.id),
      );
      expect(stripe.paymentMethods.list).toHaveBeenCalledTimes(2);
      expect(stripe.paymentMethods.list).toHaveBeenNthCalledWith(1, {
        customer: "cus_123",
        type: "card",
        limit: 100,
      });
      expect(stripe.paymentMethods.list).toHaveBeenNthCalledWith(2, {
        customer: "cus_123",
        type: "card",
        limit: 100,
        starting_after: "pm_100",
      });
    });

    it("detaches an earlier copy of the card found on the second page", async () => {
      savedNewCard();
      stripe.paymentMethods.list.mockResolvedValueOnce(pageOne).mockResolvedValueOnce({
        data: [...pageTwo.data, card(151, "fp_dup"), newCard()],
        has_more: false,
      });
      stripe.paymentMethods.detach.mockResolvedValue({ id: "pm_151" });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        service.processMethod({ ...context, setupIntentId: "seti_new" }),
      ).resolves.toStrictEqual({ id: "pm_new", result: "SUCCESSFULLY_TOKENIZED" });
      expect(stripe.paymentMethods.detach).toHaveBeenCalledTimes(1);
      expect(stripe.paymentMethods.detach).toHaveBeenCalledWith("pm_151");
    });

    it.each([[], [card(1, "fp_dup")]])(
      "does not act on an incomplete list if the cursor stalls (case %#)",
      async (...copies) => {
        savedNewCard();
        stripe.paymentMethods.list
          .mockResolvedValueOnce({ data: [card(1, "fp_dup")], has_more: true })
          .mockResolvedValueOnce({ data: copies, has_more: true });
        const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

        await expect(
          service.processMethod({ ...context, setupIntentId: "seti_new" }),
        ).resolves.toStrictEqual({ id: "pm_new", result: "SUCCESSFULLY_TOKENIZED" });
        expect(stripe.paymentMethods.list).toHaveBeenCalledTimes(2);
        expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
      },
    );

    it("detaches nothing when the second page can't be read", async () => {
      savedNewCard();
      stripe.paymentMethods.list
        .mockResolvedValueOnce({
          data: [card(1, "fp_dup"), ...pageOne.data.slice(1)],
          has_more: true,
        })
        .mockRejectedValueOnce(new Error("Stripe unavailable"));
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      // The card is saved either way; the clean-up is reported as unknown and logged.
      await expect(
        service.processMethod({ ...context, setupIntentId: "seti_new" }),
      ).resolves.toStrictEqual({ id: "pm_new", result: "SUCCESSFULLY_TOKENIZED" });
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    });

    it("detaches nothing when a page has no has_more", async () => {
      savedNewCard();
      stripe.paymentMethods.detach.mockReset();
      stripe.paymentMethods.list.mockReset().mockResolvedValueOnce({ data: [card(1, "fp_dup")] });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        service.processMethod({ ...context, setupIntentId: "seti_new" }),
      ).resolves.toStrictEqual({ id: "pm_new", result: "SUCCESSFULLY_TOKENIZED" });
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    });

    it("detaches nothing when a page has no data array", async () => {
      savedNewCard();
      stripe.paymentMethods.detach.mockReset();
      /*
       * The first page holds an earlier copy of the new card. The second page's data is a
       * string: iterable, so only the array check stops it from reading as an empty last page.
       */
      const pages = () =>
        stripe.paymentMethods.list
          .mockReset()
          .mockResolvedValueOnce({
            data: [card(1, "fp_dup"), ...pageOne.data.slice(1)],
            has_more: true,
          })
          .mockResolvedValueOnce({ data: "pm_002", has_more: false });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      pages();
      await expect(
        service.processMethod({ ...context, setupIntentId: "seti_new" }),
      ).resolves.toStrictEqual({ id: "pm_new", result: "SUCCESSFULLY_TOKENIZED" });
      expect(stripe.paymentMethods.list).toHaveBeenCalledTimes(2);
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();

      pages();
      await expect(service.list(context)).rejects.toThrow("Stripe returned a malformed card page");
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    });

    const withoutKey = (entry: Record<string, unknown>, key: string) =>
      Object.fromEntries(Object.entries(entry).filter(([name]) => name !== key));
    const unreadable: Array<[string, unknown]> = [
      ["null", null],
      ["an entry without card", withoutKey(card(151, "fp_dup"), "card")],
      ["an entry without id", withoutKey(card(151, "fp_dup"), "id")],
      ["an empty ID", listed("", 151)],
      ["a blank ID", listed(" \t ", 151)],
      ["an ID containing whitespace", listed("pm_ 151", 151)],
      ["an ID with only the prefix", listed("pm_", 151)],
      ["a PaymentIntent ID", listed("pi_151", 151)],
      ["an ID with a hyphen", listed("pm_42-01", 151)],
      ["a 300-character ID", listed(`pm_${"a".repeat(297)}`, 151)],
      ["an ID one character too long", listed(`pm_${"a".repeat(201)}`, 151)],
      ["an upper-case prefix", listed("PM_151", 151)],
      ["an ID with an underscore after the prefix", listed("pm_15_1", 151)],
      ["an ID with non-ASCII digits", listed("pm_１５１", 151)],
      ["a created that is not a number", { ...card(151, "fp_dup"), created: "151" }],
      ["an empty brand", listed("pm_151", 151, { brand: "" })],
      ["a blank brand", listed("pm_151", 151, { brand: "   " })],
      [
        "a card without last4",
        { ...card(151, "fp_dup"), card: withoutKey(card(151, "fp_dup").card as never, "last4") },
      ],
      ["empty last4", listed("pm_151", 151, { last4: "" })],
      ["blank last4", listed("pm_151", 151, { last4: "    " })],
      ["short last4", listed("pm_151", 151, { last4: "424" })],
      ["long last4", listed("pm_151", 151, { last4: "42424" })],
      ["non-digit last4", listed("pm_151", 151, { last4: "42a2" })],
      ["non-ASCII last4", listed("pm_151", 151, { last4: "４２４２" })],
      ["numeric last4", listed("pm_151", 151, { last4: 4242 })],
      ["expiry month zero", listed("pm_151", 151, { exp_month: 0 })],
      ["expiry month 13", listed("pm_151", 151, { exp_month: 13 })],
      ["a fractional month", listed("pm_151", 151, { exp_month: 1.5 })],
      ["a non-finite month", listed("pm_151", 151, { exp_month: NaN })],
      ["expiry year zero", listed("pm_151", 151, { exp_year: 0 })],
      ["a two-digit year", listed("pm_151", 151, { exp_year: 30 })],
      ["a five-digit year", listed("pm_151", 151, { exp_year: 10000 })],
      ["a fractional year", listed("pm_151", 151, { exp_year: 2030.5 })],
      ["a non-finite year", listed("pm_151", 151, { exp_year: Infinity })],
      ["a numeric fingerprint", listed("pm_151", 151, { fingerprint: 42 })],
      ["another customer's card", { ...card(151, "fp_dup"), customer: "cus_other" }],
      ["a detached card (customer null)", { ...card(151, "fp_dup"), customer: null }],
    ];

    it.each(unreadable)(
      "detaches nothing and lists nothing when the final page holds %s",
      async (_, entry) => {
        savedNewCard();
        stripe.paymentMethods.detach.mockReset();
        const pages = () =>
          stripe.paymentMethods.list
            .mockReset()
            .mockResolvedValueOnce({
              data: [card(1, "fp_dup"), ...pageOne.data.slice(1)],
              has_more: true,
            })
            .mockResolvedValueOnce({ data: [...pageTwo.data, entry], has_more: false });
        const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

        pages();
        await expect(service.list(context)).rejects.toThrow(/^Stripe returned a (malformed )?card/);

        pages();
        await expect(
          service.processMethod({ ...context, setupIntentId: "seti_new" }),
        ).resolves.toStrictEqual({ id: "pm_new", result: "SUCCESSFULLY_TOKENIZED" });
        expect(stripe.paymentMethods.list).toHaveBeenCalledTimes(2);
        expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
      },
    );

    it.each([
      [
        "an expanded customer",
        { ...card(151, "fp_dup"), customer: { id: "cus_123", object: "customer" } },
      ],
      ["a null fingerprint", listed("pm_151", 151, { fingerprint: null })],
      ["a past expiry", listed("pm_151", 151, { exp_month: 1, exp_year: 2020 })],
      ["a December expiry", listed("pm_151", 151, { exp_month: 12 })],
      [
        "no fingerprint",
        { ...card(151), card: withoutKey(card(151).card as never, "fingerprint") },
      ],
    ])("accepts a card of this customer with %s", async (_, entry) => {
      vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
      stripe.paymentMethods.list
        .mockReset()
        .mockResolvedValueOnce(pageOne)
        .mockResolvedValueOnce({ data: [...pageTwo.data, entry], has_more: false });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      const { paymentMethods } = await service.list(context);

      expect(paymentMethods).toHaveLength(151);
      expect(paymentMethods.at(-1)).toMatchObject({ id: "pm_151", name: "visa •••• 4242" });
    });

    it("list fails instead of answering part of the cards when a page has no has_more", async () => {
      vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
      stripe.paymentMethods.list
        .mockReset()
        .mockResolvedValueOnce(pageOne)
        .mockResolvedValueOnce({ data: pageTwo.data });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(service.list(context)).rejects.toThrow("Stripe returned a malformed card page");
    });

    it("skips an earlier copy something else already detached and keeps going", async () => {
      savedNewCard();
      stripe.paymentMethods.list.mockResolvedValueOnce({
        data: [card(1, "fp_dup"), card(2, "fp_dup"), newCard()],
        has_more: false,
      });
      stripe.paymentMethods.detach
        .mockRejectedValueOnce(
          Object.assign(
            new Error("The payment method you provided is not attached to a customer"),
            {
              type: "StripeInvalidRequestError",
              code: "payment_method_unexpected_state",
            },
          ),
        )
        .mockResolvedValueOnce({ id: "pm_002" });
      // pm_new is still attached; pm_001 was detached by another call.
      stripe.paymentMethods.retrieve.mockImplementation(async (id: string) =>
        id === "pm_new" ? newCard() : { id, customer: null },
      );
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        service.processMethod({ ...context, setupIntentId: "seti_new" }),
      ).resolves.toStrictEqual({ id: "pm_new", result: "SUCCESSFULLY_TOKENIZED" });
      expect(stripe.paymentMethods.detach.mock.calls.map(([id]) => id)).toStrictEqual([
        "pm_001",
        "pm_002",
      ]);
    });
  });

  describe("the just-saved card must agree with Stripe's list", () => {
    const savedNew = (retrieved: Record<string, unknown>) => {
      vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
      stripe.setupIntents.retrieve.mockResolvedValue({
        id: "seti_new",
        customer: "cus_123",
        status: "succeeded",
        payment_method: "pm_new",
      });
      stripe.paymentMethods.retrieve.mockReset().mockResolvedValue(retrieved);
      stripe.paymentMethods.list.mockReset();
      stripe.paymentMethods.detach.mockReset();
    };
    const pageOf = (...data: Array<Record<string, unknown>>) => ({ data, has_more: false });
    const process = () =>
      new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo).processMethod({
        ...context,
        setupIntentId: "seti_new",
      });
    const earlierCopy = listed("pm_001", 900, { fingerprint: "fp_dup" });

    it.each([
      [
        "retrieve answers created as a string (1001) and the list says 1000",
        { ...listed("pm_new", 1000, { fingerprint: "fp_dup" }), created: "1001" },
        [pageOf(listed("pm_new", 1000, { fingerprint: "fp_dup" }), earlierCopy)],
      ],
      [
        "the list says created 1000 and retrieve says 1001",
        listed("pm_new", 1001, { fingerprint: "fp_dup" }),
        [pageOf(listed("pm_new", 1000, { fingerprint: "fp_dup" }), earlierCopy)],
      ],
      [
        "the list lacks the just-saved card",
        listed("pm_new", 1000, { fingerprint: "fp_dup" }),
        [pageOf(earlierCopy)],
      ],
      [
        "the list gives the just-saved card another fingerprint",
        listed("pm_new", 1000, { fingerprint: "fp_dup" }),
        [pageOf(listed("pm_new", 1000, { fingerprint: "fp_other" }), earlierCopy)],
      ],
      [
        "the just-saved card is listed twice, across two pages",
        listed("pm_new", 1000, { fingerprint: "fp_dup" }),
        [
          {
            data: [earlierCopy, listed("pm_new", 1000, { fingerprint: "fp_dup" })],
            has_more: true,
          },
          pageOf(listed("pm_new", 1000, { fingerprint: "fp_dup" })),
        ],
      ],
    ])("detaches nothing when %s", async (_, retrieved, pages) => {
      savedNew(retrieved);
      for (const page of pages) stripe.paymentMethods.list.mockResolvedValueOnce(page);

      await expect(process()).resolves.toStrictEqual({
        id: "pm_new",
        result: "SUCCESSFULLY_TOKENIZED",
      });
      // A created that isn't a number makes the just-saved card unreadable: no list is read.
      expect(stripe.paymentMethods.list).toHaveBeenCalledTimes(
        typeof retrieved.created === "number" ? pages.length : 0,
      );
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    });

    it.each([
      ["an empty last4", listed("pm_new", 1000, { fingerprint: "fp_dup", last4: "" })],
      ["card null", { ...listed("pm_new", 1000), card: null }],
    ])(
      "detaches nothing and reads no list when retrieve answers the just-saved card with %s",
      async (_, retrieved) => {
        savedNew(retrieved);
        stripe.paymentMethods.list.mockResolvedValue(pageOf(earlierCopy));

        await expect(process()).resolves.toStrictEqual({
          id: "pm_new",
          result: "SUCCESSFULLY_TOKENIZED",
        });
        expect(stripe.paymentMethods.list).not.toHaveBeenCalled();
        expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
      },
    );
  });

  it("refuses to pay with a card when Stripe answers about another one", async () => {
    vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    stripe.paymentMethods.retrieve
      .mockReset()
      .mockResolvedValue({ ...listed("pm_other", 100), customer: "cus_123" });
    const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

    const error = await service
      .resolveForPayment({ ...context, paymentMethodId: "pm_new" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(StoredPaymentMethodUnavailableError);
    expect((error as Error).message).toBe("Stripe returned a different payment method");
  });

  describe("removing a saved card is idempotent", () => {
    const notAttached = () =>
      Object.assign(new Error("The payment method you provided is not attached to a customer"), {
        type: "StripeInvalidRequestError",
        code: "payment_method_unexpected_state",
      });

    beforeEach(() => {
      vi.spyOn(customerRepo, "get").mockResolvedValue("cus_123");
    });

    it("answers SUCCESSFULLY_DELETED for a card that is already detached (customer: null), without detaching", async () => {
      stripe.paymentMethods.retrieve.mockResolvedValue({ id: "pm_gone", customer: null });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        service.remove({ ...context, paymentMethodId: "pm_gone" }),
      ).resolves.toStrictEqual({ result: "SUCCESSFULLY_DELETED" });
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    });

    it.each([
      ["without a customer field", { id: "pm_123" }],
      ["with an undefined customer", { id: "pm_123", customer: undefined }],
      ["with an empty customer", { id: "pm_123", customer: "" }],
      ["with a customer object without an id", { id: "pm_123", customer: {} }],
      ["with a numeric customer", { id: "pm_123", customer: 7 }],
    ])("refuses, without detaching, a card Stripe returns %s", async (_name, method) => {
      stripe.paymentMethods.retrieve.mockReset().mockResolvedValue(method);
      stripe.paymentMethods.detach.mockReset();
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(service.remove({ ...context, paymentMethodId: "pm_123" })).rejects.toThrow(
        "Stripe returned the payment method without a readable customer",
      );
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    });

    it("rethrows when the re-read after a refused detach has no readable customer", async () => {
      stripe.paymentMethods.retrieve
        .mockReset()
        .mockResolvedValueOnce({ id: "pm_123", customer: "cus_123" })
        .mockResolvedValueOnce({ id: "pm_123" });
      stripe.paymentMethods.detach.mockReset().mockRejectedValueOnce(notAttached());
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(service.remove({ ...context, paymentMethodId: "pm_123" })).rejects.toThrow(
        "Stripe returned the payment method without a readable customer",
      );
    });

    it("answers SUCCESSFULLY_DELETED when Stripe has no such payment method", async () => {
      stripe.paymentMethods.retrieve.mockRejectedValue(
        Object.assign(new Error("No such PaymentMethod"), { code: "resource_missing" }),
      );
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        service.remove({ ...context, paymentMethodId: "pm_missing" }),
      ).resolves.toStrictEqual({ result: "SUCCESSFULLY_DELETED" });
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    });

    it("rethrows any other error reading the card", async () => {
      stripe.paymentMethods.retrieve.mockRejectedValue(
        Object.assign(new Error("Connection reset"), { type: "StripeConnectionError" }),
      );
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(service.remove({ ...context, paymentMethodId: "pm_123" })).rejects.toThrow(
        "Connection reset",
      );
      expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
    });

    it.each(["cus_other", { id: "cus_other" }])(
      "answers FAILED_TO_DELETE for another customer's card and never detaches it",
      async (customer) => {
        stripe.paymentMethods.retrieve.mockResolvedValue({ id: "pm_other", customer });
        const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

        await expect(
          service.remove({ ...context, paymentMethodId: "pm_other" }),
        ).resolves.toStrictEqual({
          result: "FAILED_TO_DELETE",
          error: "Payment method customer mismatch",
        });
        expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
      },
    );

    it("answers SUCCESSFULLY_DELETED when the card was detached between the read and the detach", async () => {
      stripe.paymentMethods.retrieve
        .mockResolvedValueOnce({ id: "pm_123", customer: "cus_123" })
        .mockResolvedValueOnce({ id: "pm_123", customer: null });
      stripe.paymentMethods.detach.mockRejectedValueOnce(notAttached());
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        service.remove({ ...context, paymentMethodId: "pm_123" }),
      ).resolves.toStrictEqual({ result: "SUCCESSFULLY_DELETED" });
      expect(stripe.paymentMethods.retrieve).toHaveBeenCalledTimes(2);
    });

    it("rethrows a detach failure when the card is still attached", async () => {
      stripe.paymentMethods.retrieve.mockResolvedValue({ id: "pm_123", customer: "cus_123" });
      stripe.paymentMethods.detach.mockRejectedValueOnce(
        Object.assign(new Error("Stripe unavailable"), { type: "StripeAPIError" }),
      );
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(service.remove({ ...context, paymentMethodId: "pm_123" })).rejects.toThrow(
        "Stripe unavailable",
      );
    });

    it("answers SUCCESSFULLY_DELETED to both of two concurrent removals of the same card", async () => {
      // A small model of Stripe: the first detach wins, the second is refused as not attached.
      let owner: string | null = "cus_123";

      stripe.paymentMethods.retrieve.mockImplementation(async () => {
        await Promise.resolve();

        return { id: "pm_123", customer: owner };
      });
      stripe.paymentMethods.detach.mockImplementation(async () => {
        await Promise.resolve();
        if (!owner) throw notAttached();
        owner = null;

        return { id: "pm_123", customer: null };
      });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        Promise.all([
          service.remove({ ...context, paymentMethodId: "pm_123" }),
          service.remove({ ...context, paymentMethodId: "pm_123" }),
        ]),
      ).resolves.toStrictEqual([
        { result: "SUCCESSFULLY_DELETED" },
        { result: "SUCCESSFULLY_DELETED" },
      ]);
      // Both read the card while it was attached, so both tried to detach it.
      expect(stripe.paymentMethods.detach).toHaveBeenCalledTimes(2);
    });

    it("answers SUCCESSFULLY_DELETED when the detach answers the card detached", async () => {
      stripe.paymentMethods.retrieve.mockResolvedValue({ id: "pm_123", customer: "cus_123" });
      stripe.paymentMethods.detach.mockResolvedValue({ id: "pm_123", customer: null });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        service.remove({ ...context, paymentMethodId: "pm_123" }),
      ).resolves.toStrictEqual({ result: "SUCCESSFULLY_DELETED" });
      expect(stripe.paymentMethods.detach).toHaveBeenCalledWith("pm_123");
      expect(stripe.paymentMethods.retrieve).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["detached", { id: "pm_B", customer: null }],
      ["owned by the customer", { id: "pm_B", customer: "cus_123" }],
    ])(
      "throws and never detaches when Stripe's read answers another payment method, %s",
      async (_name, method) => {
        stripe.paymentMethods.retrieve.mockResolvedValue(method);
        const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

        await expect(service.remove({ ...context, paymentMethodId: "pm_123" })).rejects.toThrow(
          "Stripe returned a different payment method",
        );
        expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
      },
    );

    it("throws when detach answers the card still attached and the reread agrees", async () => {
      stripe.paymentMethods.retrieve.mockResolvedValue({ id: "pm_123", customer: "cus_123" });
      stripe.paymentMethods.detach.mockResolvedValue({ id: "pm_123", customer: "cus_123" });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(service.remove({ ...context, paymentMethodId: "pm_123" })).rejects.toThrow(
        "Stripe did not detach the payment method",
      );
      expect(stripe.paymentMethods.retrieve).toHaveBeenCalledTimes(2);
    });

    it("answers SUCCESSFULLY_DELETED when detach's answer names another card but the reread shows it detached", async () => {
      stripe.paymentMethods.retrieve
        .mockResolvedValueOnce({ id: "pm_123", customer: "cus_123" })
        .mockResolvedValueOnce({ id: "pm_123", customer: null });
      stripe.paymentMethods.detach.mockResolvedValue({ id: "pm_B", customer: null });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(
        service.remove({ ...context, paymentMethodId: "pm_123" }),
      ).resolves.toStrictEqual({ result: "SUCCESSFULLY_DELETED" });
      expect(stripe.paymentMethods.retrieve).toHaveBeenCalledTimes(2);
    });

    it("throws when the reread after detach answers another payment method", async () => {
      stripe.paymentMethods.retrieve
        .mockResolvedValueOnce({ id: "pm_123", customer: "cus_123" })
        .mockResolvedValueOnce({ id: "pm_B", customer: null });
      stripe.paymentMethods.detach.mockResolvedValue({ id: "pm_B", customer: null });
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(service.remove({ ...context, paymentMethodId: "pm_123" })).rejects.toThrow(
        "Stripe returned a different payment method",
      );
    });

    const replies = {
      "a refused detach": () => stripe.paymentMethods.detach.mockRejectedValueOnce(notAttached()),
      "a null detach reply": () => stripe.paymentMethods.detach.mockResolvedValueOnce(null),
      "a detach reply missing the customer": () =>
        stripe.paymentMethods.detach.mockResolvedValueOnce({ id: "pm_123" }),
      "a detach answer naming another card": () =>
        stripe.paymentMethods.detach.mockResolvedValueOnce({ id: "pm_B", customer: null }),
      "a detach answer still owned": () =>
        stripe.paymentMethods.detach.mockResolvedValueOnce({ id: "pm_123", customer: "cus_123" }),
    };
    const foreignOwners = {
      "an ID": "cus_other",
      "an expanded customer": { id: "cus_other", object: "customer" },
    };

    it.each(
      Object.keys(replies).flatMap((reply) =>
        Object.keys(foreignOwners).map((owner) => [reply, owner] as const),
      ),
    )(
      "throws when the reread after %s shows the card owned by another customer as %s",
      async (reply, owner) => {
        stripe.paymentMethods.retrieve
          .mockResolvedValueOnce({ id: "pm_123", customer: "cus_123" })
          .mockResolvedValueOnce({
            id: "pm_123",
            customer: foreignOwners[owner as keyof typeof foreignOwners],
          });
        replies[reply as keyof typeof replies]();
        const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

        await expect(service.remove({ ...context, paymentMethodId: "pm_123" })).rejects.toThrow(
          "Stripe returned the payment method owned by another customer",
        );
        expect(stripe.paymentMethods.retrieve).toHaveBeenCalledTimes(2);
      },
    );

    it("throws when the reread after a refused detach answers another payment method", async () => {
      stripe.paymentMethods.retrieve
        .mockResolvedValueOnce({ id: "pm_123", customer: "cus_123" })
        .mockResolvedValueOnce({ id: "pm_B", customer: null });
      stripe.paymentMethods.detach.mockRejectedValueOnce(notAttached());
      const service = new StoredPaymentMethodsService(mockedAppConfigRepo, customerRepo);

      await expect(service.remove({ ...context, paymentMethodId: "pm_123" })).rejects.toThrow(
        "Stripe returned a different payment method",
      );
    });
  });
});
