import { createHash } from "node:crypto";

import type Stripe from "stripe";

import { BaseError } from "@/lib/errors";
import { createLogger } from "@/lib/logger";
import { type StripeConfig } from "@/modules/app-config/domain/stripe-config";
import { type AppConfigRepo } from "@/modules/app-config/repositories/app-config-repo";
import { getStripePostgresPool } from "@/modules/postgres/postgres";
import { StripeClient } from "@/modules/stripe/stripe-client";

import { type StoredPaymentAccess, StoredPaymentCustomerRepo } from "./customer-repo";

type User = { id: string; email?: string | null };
type Context = StoredPaymentAccess & { channelId: string; user: User };

export const StoredPaymentMethodUnavailableError = BaseError.subclass(
  "StoredPaymentMethodUnavailableError",
  {
    props: { _internalName: "StoredPaymentMethod.Unavailable" as const },
  },
);

function ownerOf(method: Stripe.PaymentMethod): string | undefined {
  return typeof method.customer === "string" ? method.customer : method.customer?.id;
}

type Ownership = { kind: "owned"; id: string } | { kind: "detached" } | { kind: "malformed" };

/**
 * Who the payment method belongs to, as Stripe answered. `customer: null` is a detached card; a
 * customer ID, or an expanded (or deleted) customer with one, owns it. Anything else (the field
 * missing, another type) can't be read, and is never taken as detached.
 */
function ownership(method: Stripe.PaymentMethod): Ownership {
  const customer: unknown = method.customer;

  if (customer === null) return { kind: "detached" };
  if (typeof customer === "string" && customer) return { kind: "owned", id: customer };
  if (typeof customer === "object" && customer && "id" in customer) {
    const { id } = customer;

    if (typeof id === "string" && id) return { kind: "owned", id };
  }

  return { kind: "malformed" };
}

const UNREADABLE_CUSTOMER = "Stripe returned the payment method without a readable customer";

/**
 * Match the storefront's isCheckoutPaymentMethodId. A card checkout can't use
 * must never authorize duplicate cleanup.
 */
export function isUsablePaymentMethodId(value: unknown): value is string {
  return typeof value === "string" && /^pm_[A-Za-z0-9]{1,200}$/.test(value);
}

/**
 * Both listing and duplicate cleanup need an ID checkout accepts and display fields on every page.
 * Stripe returns a month and a four-digit year. Expired cards are still readable.
 * A missing or null fingerprint just means there's no duplicate check for that card.
 */
function isReadableCard(entry: unknown): entry is Stripe.PaymentMethod {
  if (typeof entry !== "object" || entry === null) return false;
  const method = entry as Record<string, unknown>;
  const card = method.card as Record<string, unknown> | null | undefined;

  return (
    isUsablePaymentMethodId(method.id) &&
    typeof method.created === "number" &&
    Number.isFinite(method.created) &&
    method.type === "card" &&
    typeof card === "object" &&
    card !== null &&
    typeof card.brand === "string" &&
    card.brand.trim() !== "" &&
    typeof card.last4 === "string" &&
    /^[0-9]{4}$/.test(card.last4) &&
    typeof card.exp_month === "number" &&
    Number.isInteger(card.exp_month) &&
    card.exp_month >= 1 &&
    card.exp_month <= 12 &&
    typeof card.exp_year === "number" &&
    Number.isInteger(card.exp_year) &&
    card.exp_year >= 1000 &&
    card.exp_year <= 9999 &&
    (card.fingerprint === undefined ||
      card.fingerprint === null ||
      typeof card.fingerprint === "string")
  );
}

function isMissing(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && "code" in error && error.code === "resource_missing",
  );
}

const CARDS_PAGE_SIZE = 100;

export class StoredPaymentMethodsService {
  private readonly logger = createLogger("StoredPaymentMethodsService");
  private readonly appConfigRepo: AppConfigRepo;
  private readonly customerRepo: StoredPaymentCustomerRepo;

  constructor(
    appConfigRepo: AppConfigRepo,
    customerRepo = new StoredPaymentCustomerRepo(getStripePostgresPool()),
  ) {
    this.appConfigRepo = appConfigRepo;
    this.customerRepo = customerRepo;
  }

  async initializeGateway(context: Context) {
    const { config } = await this.resolve(context);

    return {
      result: "SUCCESSFULLY_INITIALIZED",
      data: { stripePublishableKey: config.publishableKey },
    };
  }

  async initializeMethod(context: Context & { issuedAt?: string | null; data?: unknown }) {
    const consent = context.data as { savePaymentMethodConsent?: unknown } | null;

    if (consent?.savePaymentMethodConsent !== true) {
      return { result: "FAILED_TO_TOKENIZE", error: "Explicit saved-payment consent is required" };
    }
    /*
     * Saleor's issuance time names this card setup: it is the consent time and, with the user, the
     * idempotency key. Without a time that Saleor sent, a retry would make a second SetupIntent
     * (or a key shared by unrelated setups), so nothing is created.
     */
    const issuedAt = context.issuedAt;

    if (typeof issuedAt !== "string" || !issuedAt.trim() || Number.isNaN(Date.parse(issuedAt))) {
      return {
        result: "FAILED_TO_TOKENIZE",
        error: "Saleor sent no issuance time for this card setup",
      };
    }
    const { stripe, config, access } = await this.resolve(context);
    const customerId = await this.ensureCustomer(stripe, access, context.user);
    const setupIntent = await stripe.setupIntents.create(
      {
        customer: customerId,
        usage: "off_session",
        payment_method_types: ["card"],
        metadata: {
          saleor_user_id: context.user.id,
          saleor_api_url: context.saleorApiUrl,
          saleor_app_id: context.appId,
          consent_recorded: "true",
          consent_recorded_at: issuedAt,
        },
      },
      {
        idempotencyKey: this.idempotencyKey(
          `setup:${context.saleorApiUrl}:${context.appId}:${context.user.id}:${issuedAt}`,
        ),
      },
    );

    if (!setupIntent.client_secret)
      throw new Error("Stripe SetupIntent did not return a client secret");

    return {
      id: setupIntent.id,
      result: "ADDITIONAL_ACTION_REQUIRED",
      data: {
        clientSecret: setupIntent.client_secret,
        stripePublishableKey: config.publishableKey,
      },
    };
  }

  async processMethod(context: Context & { setupIntentId: string }) {
    const { stripe, access } = await this.resolve(context);
    const customerId = await this.customerRepo.get(access, context.user.id);

    if (!customerId) return { result: "FAILED_TO_TOKENIZE", error: "Stripe customer not found" };
    const setupIntent = await stripe.setupIntents.retrieve(context.setupIntentId);

    // An answer about another setup never finishes this one or removes an earlier copy.
    if (setupIntent.id !== context.setupIntentId)
      throw new Error("Stripe returned a different SetupIntent");
    const intentCustomer =
      typeof setupIntent.customer === "string" ? setupIntent.customer : setupIntent.customer?.id;

    if (intentCustomer !== customerId)
      return { result: "FAILED_TO_TOKENIZE", error: "SetupIntent customer mismatch" };
    if (setupIntent.status === "processing") return { id: setupIntent.id, result: "PENDING" };
    if (setupIntent.status !== "succeeded" || !setupIntent.payment_method) {
      return { result: "FAILED_TO_TOKENIZE", error: `SetupIntent is ${setupIntent.status}` };
    }
    const paymentMethodId =
      typeof setupIntent.payment_method === "string"
        ? setupIntent.payment_method
        : setupIntent.payment_method.id;

    if ((await this.detachEarlierCopies(stripe, customerId, paymentMethodId)) === "gone") {
      return { result: "FAILED_TO_TOKENIZE", error: "This card is no longer saved" };
    }

    return { id: paymentMethodId, result: "SUCCESSFULLY_TOKENIZED" };
  }

  /**
   * Saving a card the customer has already saved leaves one copy of it: the newest, which Stripe has
   * just verified. Copies of the same card number (Stripe's `card.fingerprint`) created before it are
   * detached, so the customer's list never shows the same card twice; only earlier copies, so two
   * saves of one card at once keep the later one instead of detaching each other. Every page of the
   * customer's cards is read and checked before the first detach, so a failed read, an unreadable
   * card or another customer's card on any page detaches nothing. An unusable ID for the
   * just-saved card also leaves every earlier copy in place, and so does a just-saved card that
   * can't be read or that the list doesn't show exactly once with the same creation time and
   * fingerprint: Stripe's answers then disagree about which card is the new one. The just-saved
   * card itself is never detached. A copy
   * something else detached in the meantime is skipped. Answers `gone` when the card is no longer
   * attached to the customer (a newer copy replaced it, it was removed, or Stripe no longer has it),
   * and `unknown` when Stripe can't be read: best effort, the card is saved either way and the
   * failure is logged.
   */
  private async detachEarlierCopies(
    stripe: Stripe,
    customerId: string,
    paymentMethodId: string,
  ): Promise<"kept" | "gone" | "unknown"> {
    if (!isUsablePaymentMethodId(paymentMethodId)) {
      this.logger.warn("Stripe returned an unusable ID for a just-saved card");

      return "unknown";
    }
    let saved: Stripe.PaymentMethod;

    try {
      saved = await stripe.paymentMethods.retrieve(paymentMethodId);
    } catch (error) {
      // Stripe no longer has the card just saved: it isn't saved.
      if (isMissing(error)) return "gone";
      this.logger.warn("Could not read a just-saved card", { error });

      return "unknown";
    }

    try {
      if (ownerOf(saved) !== customerId) return "gone";
      if (saved.id !== paymentMethodId) {
        this.logger.warn("Stripe returned a different ID for a just-saved card");

        return "unknown";
      }
      if (!isReadableCard(saved)) {
        this.logger.warn("Stripe returned an unreadable just-saved card");

        return "unknown";
      }
      const fingerprint = saved.card?.fingerprint;

      if (!fingerprint) return "kept";
      const methods = await this.listCards(stripe, customerId);
      const listed = methods.filter((method) => method.id === saved.id);

      if (
        listed.length !== 1 ||
        listed[0].created !== saved.created ||
        listed[0].card?.fingerprint !== fingerprint
      ) {
        this.logger.warn("Stripe's card list disagrees with the just-saved card");

        return "unknown";
      }
      const earlier = (method: Stripe.PaymentMethod) =>
        method.created < saved.created ||
        (method.created === saved.created && method.id < saved.id);

      for (const method of methods) {
        if (method.id !== saved.id && method.card?.fingerprint === fingerprint && earlier(method)) {
          try {
            await stripe.paymentMethods.detach(method.id);
          } catch (error) {
            // Another save or a removal may have detached this copy since the list.
            if (await this.isAttachedTo(stripe, method.id, customerId)) throw error;
          }
        }
      }

      return "kept";
    } catch (error) {
      this.logger.warn("Could not detach an earlier copy of a saved card", { error });

      return "unknown";
    }
  }

  async list(context: Context) {
    const { stripe, access } = await this.resolve(context);
    const customerId = await this.customerRepo.get(access, context.user.id);

    if (!customerId) return { paymentMethods: [] };
    const paymentMethods = await this.listCards(stripe, customerId);

    return {
      paymentMethods: paymentMethods.flatMap((method) => {
        if (!method.card) return [];

        return [
          {
            id: method.id,
            supportedPaymentFlows: ["INTERACTIVE"],
            type: "Credit Card",
            name: `${method.card.brand} •••• ${method.card.last4}`,
            creditCardInfo: {
              brand: method.card.brand,
              lastDigits: method.card.last4,
              expMonth: method.card.exp_month,
              expYear: method.card.exp_year,
            },
          },
        ];
      }),
    };
  }

  /**
   * Resolve only a card attached to the signed Saleor source object's customer. Every refusal is a
   * `StoredPaymentMethodUnavailableError` naming why; any other error is infrastructure.
   */
  async resolveForPayment(context: Context & { paymentMethodId: string }) {
    const { stripe, access } = await this.resolve(context);
    const customer = await this.customerRepo.get(access, context.user.id);

    if (!customer)
      throw new StoredPaymentMethodUnavailableError("The customer has no Stripe customer");
    let method: Stripe.PaymentMethod;

    try {
      method = await stripe.paymentMethods.retrieve(context.paymentMethodId);
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "resource_missing"
      ) {
        throw new StoredPaymentMethodUnavailableError("Stripe has no such payment method");
      }
      throw error;
    }
    // An answer about another card never pays with it, whoever it belongs to.
    if (method.id !== context.paymentMethodId)
      throw new Error("Stripe returned a different payment method");
    const owner = typeof method.customer === "string" ? method.customer : method.customer?.id;

    if (owner !== customer)
      throw new StoredPaymentMethodUnavailableError(
        "The payment method isn't attached to the customer's Stripe customer",
      );
    if (method.type !== "card" || !method.card)
      throw new StoredPaymentMethodUnavailableError("The payment method isn't a card");

    return { customer, paymentMethod: method.id };
  }

  async remove(context: Context & { paymentMethodId: string }) {
    const { stripe, access } = await this.resolve(context);
    const customerId = await this.customerRepo.get(access, context.user.id);

    if (!customerId) return { result: "FAILED_TO_DELETE", error: "Stripe customer not found" };
    let paymentMethod: Stripe.PaymentMethod;

    try {
      paymentMethod = await stripe.paymentMethods.retrieve(context.paymentMethodId);
    } catch (error) {
      // Stripe no longer has the card: there is nothing left to remove.
      if (isMissing(error)) return { result: "SUCCESSFULLY_DELETED" };
      throw error;
    }
    // An answer about another card never removes this one, nor counts as its removal.
    if (paymentMethod.id !== context.paymentMethodId)
      throw new Error("Stripe returned a different payment method");
    const owner = ownership(paymentMethod);

    // Already detached (an earlier or concurrent removal): the removal's outcome already holds.
    if (owner.kind === "detached") return { result: "SUCCESSFULLY_DELETED" };
    // An answer that doesn't say whose card it is never counts as removed.
    if (owner.kind === "malformed") throw new Error(UNREADABLE_CUSTOMER);
    if (owner.id !== customerId)
      return { result: "FAILED_TO_DELETE", error: "Payment method customer mismatch" };

    let detached: Stripe.PaymentMethod;

    try {
      detached = await stripe.paymentMethods.detach(context.paymentMethodId);
    } catch (error) {
      /*
       * A concurrent removal may have detached it between the retrieve and this detach; Stripe then
       * refuses the detach. Its message isn't a contract, so the card is read again instead.
       */
      if (await this.isAttachedTo(stripe, context.paymentMethodId, customerId)) throw error;

      return { result: "SUCCESSFULLY_DELETED" };
    }
    /*
     * Stripe answers the detached card with `customer: null`. Any other answer (another card, still
     * owned, unreadable) proves nothing, so the card is read again.
     */
    if (detached?.id === context.paymentMethodId && ownership(detached).kind === "detached")
      return { result: "SUCCESSFULLY_DELETED" };
    if (await this.isAttachedTo(stripe, context.paymentMethodId, customerId))
      throw new Error("Stripe did not detach the payment method");

    return { result: "SUCCESSFULLY_DELETED" };
  }

  /**
   * Answers whether the payment method is still attached to the customer, reading it from Stripe.
   * Only a detached payment method, or one Stripe no longer has, is not attached. One returned
   * without a readable customer, owned by another customer (Stripe never attaches a detached
   * card again), or an answer naming another payment method, throws.
   */
  private async isAttachedTo(
    stripe: Stripe,
    paymentMethodId: string,
    customerId: string,
  ): Promise<boolean> {
    let method: Stripe.PaymentMethod;

    try {
      method = await stripe.paymentMethods.retrieve(paymentMethodId);
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
    if (method.id !== paymentMethodId)
      throw new Error("Stripe returned a different payment method");
    const owner = ownership(method);

    if (owner.kind === "malformed") throw new Error(UNREADABLE_CUSTOMER);
    if (owner.kind === "owned" && owner.id !== customerId)
      throw new Error("Stripe returned the payment method owned by another customer");

    return owner.kind === "owned";
  }

  /**
   * Every card saved on the customer, read page by page. Throws if any page can't be read, or has no
   * `data` list or boolean `has_more`, or if any entry is not a readable card owned by this customer,
   * so a caller never acts on part of the list or on a card that isn't the customer's.
   */
  private async listCards(stripe: Stripe, customerId: string): Promise<Stripe.PaymentMethod[]> {
    const cards: Stripe.PaymentMethod[] = [];
    const cursors = new Set<string>();
    let startingAfter: string | undefined;

    for (;;) {
      const page = await stripe.paymentMethods.list({
        customer: customerId,
        type: "card",
        limit: CARDS_PAGE_SIZE,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });

      if (!Array.isArray(page.data) || typeof page.has_more !== "boolean") {
        throw new Error("Stripe returned a malformed card page");
      }
      for (const entry of page.data as unknown[]) {
        if (!isReadableCard(entry)) throw new Error("Stripe returned a malformed card");
        const owner = ownership(entry);

        if (owner.kind !== "owned" || owner.id !== customerId) {
          throw new Error("Stripe returned a card of another customer");
        }
        cards.push(entry);
      }
      const last = page.data.at(-1);

      if (!page.has_more) return cards;
      if (!last?.id || cursors.has(last.id)) {
        throw new Error("Stripe returned a card page without a new cursor");
      }
      cursors.add(last.id);
      startingAfter = last.id;
    }
  }

  private async resolve(context: Context): Promise<{
    stripe: Stripe;
    config: StripeConfig;
    access: StoredPaymentAccess;
  }> {
    const result = await this.appConfigRepo.getStripeConfig({
      channelId: context.channelId,
      appId: context.appId,
      saleorApiUrl: context.saleorApiUrl,
    });

    if (result.isErr()) throw result.error;
    if (!result.value) throw new Error("Stripe channel configuration not found");

    return {
      stripe: StripeClient.createFromRestrictedKey(result.value.restrictedKey).nativeClient,
      config: result.value,
      access: { saleorApiUrl: context.saleorApiUrl, appId: context.appId },
    };
  }

  private async ensureCustomer(
    stripe: Stripe,
    access: StoredPaymentAccess,
    user: User,
  ): Promise<string> {
    const existing = await this.customerRepo.get(access, user.id);

    if (existing) return existing;
    const customer = await stripe.customers.create(
      { email: user.email ?? undefined, metadata: { saleor_user_id: user.id } },
      {
        idempotencyKey: this.idempotencyKey(
          `customer:${access.saleorApiUrl}:${access.appId}:${user.id}`,
        ),
      },
    );

    await this.customerRepo.put(access, user.id, customer.id);

    return customer.id;
  }

  private idempotencyKey(value: string): string {
    return `opie_${createHash("sha256").update(value).digest("hex")}`;
  }
}
