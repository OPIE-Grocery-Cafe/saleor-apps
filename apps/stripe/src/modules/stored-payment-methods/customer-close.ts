import { createHash } from "node:crypto";

import type Stripe from "stripe";

import { createLogger } from "@/lib/logger";
import { type AppConfigRepo } from "@/modules/app-config/repositories/app-config-repo";
import { StripeClient } from "@/modules/stripe/stripe-client";
import { type StripeRestrictedKey } from "@/modules/stripe/stripe-restricted-key";

import { type StoredPaymentAccess, type StoredPaymentCustomerRepo } from "./customer-repo";

/**
 * Closing a customer's Stripe customer when their OPIE account is purged (account deletion, D-187).
 * The sync service asks through the signed `POST /api/internal/customer-close` and keeps retrying this
 * step on its own, while the rest of the purge goes ahead, until it answers `closed` or `no_customer`
 * (D-239). Only the app's own mapping is read, never the Saleor user, so it still works after the
 * purge has deleted that user:
 *
 * - `pending`: the customer has a PaymentIntent Stripe is still working on (`requires_capture`,
 *   `processing`, `requires_action`) or an open dispute. Nothing changes; sync asks again later.
 * - `closed`: every payment method saved on the customer is detached, so nothing left on file can be
 *   charged, and the user's mapping is removed. The Stripe customer itself is kept, with its payments,
 *   refunds and disputes, just as OPIE's back office keeps the contact (decided 8 December 2026,
 *   OPI-415): deleting it would only lose that history.
 * - `no_customer`: the user has no mapping, or Stripe no longer has the customer (deleted by an
 *   earlier version of this close, or unknown to every configured account); a mapping left behind is
 *   removed. A repeated call after `closed` answers this.
 *
 * Before the purge's irreversible steps, the sync service asks `readiness()` through the signed
 * `POST /api/internal/customer-close-readiness` (D-250). It reads the same holds and changes nothing:
 * `clear`, `pending` (with the same reasons) or `no_customer`.
 */

export type CustomerCloseResult =
  | { status: "closed" }
  | { status: "no_customer" }
  | { status: "pending"; reason: "payment_in_progress" | "open_dispute" };

/** PaymentIntent states in which Stripe may still move money for the customer. */
const PENDING_PAYMENT_STATES = new Set<Stripe.PaymentIntent.Status>([
  "requires_capture",
  "processing",
  "requires_action",
]);

/** Dispute states that are not settled yet. */
const OPEN_DISPUTE_STATES = new Set<Stripe.Dispute.Status>([
  "warning_needs_response",
  "warning_under_review",
  "needs_response",
  "under_review",
]);

export type CustomerCloseReadiness =
  | { status: "clear" }
  | { status: "no_customer" }
  | { status: "pending"; reason: "payment_in_progress" | "open_dispute" };

type CreateStripe = (key: StripeRestrictedKey) => Stripe;

function isMissing(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && "code" in error && error.code === "resource_missing",
  );
}

export class StoredPaymentCustomerCloser {
  private readonly logger = createLogger("StoredPaymentCustomerCloser");
  private readonly appConfigRepo: AppConfigRepo;
  private readonly customerRepo: StoredPaymentCustomerRepo;
  private readonly createStripe: CreateStripe;

  constructor(deps: {
    appConfigRepo: AppConfigRepo;
    customerRepo: StoredPaymentCustomerRepo;
    createStripe?: CreateStripe;
  }) {
    this.appConfigRepo = deps.appConfigRepo;
    this.customerRepo = deps.customerRepo;
    this.createStripe =
      deps.createStripe ?? ((key) => StripeClient.createFromRestrictedKey(key).nativeClient);
  }

  /** Whether `close()` would go ahead now. Read-only: a leftover mapping is left for `close()`. */
  async readiness(
    access: StoredPaymentAccess,
    saleorUserId: string,
  ): Promise<CustomerCloseReadiness> {
    const customerId = await this.customerRepo.get(access, saleorUserId);

    if (!customerId) return { status: "no_customer" };
    const stripe = await this.accountHolding(access, customerId);

    if (!stripe) return { status: "no_customer" };
    const pending = await this.pendingReason(stripe, customerId);

    return pending ? { status: "pending", reason: pending } : { status: "clear" };
  }

  async close(
    access: StoredPaymentAccess,
    saleorUserId: string,
    requestId: string,
  ): Promise<CustomerCloseResult> {
    const customerId = await this.customerRepo.get(access, saleorUserId);

    if (!customerId) return { status: "no_customer" };
    const stripe = await this.accountHolding(access, customerId);

    if (!stripe) {
      await this.customerRepo.remove(access, saleorUserId, customerId);

      return { status: "no_customer" };
    }
    const pending = await this.pendingReason(stripe, customerId);

    if (pending) {
      this.logger.info("Stripe customer close is waiting", { reason: pending });

      return { status: "pending", reason: pending };
    }
    const detached = await this.detachSavedPaymentMethods(
      stripe,
      customerId,
      `customer-close:${access.saleorApiUrl}:${access.appId}:${requestId}`,
    );

    await this.customerRepo.remove(access, saleorUserId, customerId);
    this.logger.info("Saved payment methods removed for account deletion; Stripe customer kept", {
      detached,
    });

    return { status: "closed" };
  }

  /**
   * Detaches every payment method saved on the customer and answers how many there were. Each detach
   * is keyed by the request (`keyBase`) and the method, and a retry after a lost answer or a partial
   * failure starts again from what is still attached.
   */
  private async detachSavedPaymentMethods(
    stripe: Stripe,
    customerId: string,
    keyBase: string,
  ): Promise<number> {
    // Collected before any detach: a detached method would no longer anchor the next page's cursor.
    const ids: string[] = [];

    for await (const method of stripe.customers.listPaymentMethods(customerId, { limit: 100 })) {
      ids.push(method.id);
    }
    for (const id of ids) {
      try {
        await stripe.paymentMethods.detach(id, undefined, {
          idempotencyKey: `opie_${createHash("sha256").update(`${keyBase}:${id}`).digest("hex")}`,
        });
      } catch (error) {
        // Another call may have detached it since the list: that is the outcome this step wants.
        if (await this.stillAttached(stripe, id, customerId)) throw error;
      }
    }

    return ids.length;
  }

  private async stillAttached(stripe: Stripe, id: string, customerId: string): Promise<boolean> {
    try {
      const method = await stripe.paymentMethods.retrieve(id);
      const owner = typeof method.customer === "string" ? method.customer : method.customer?.id;

      return owner === customerId;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  /**
   * The Stripe account (of the installation's configurations) that still holds the customer, or null
   * when none does: every configuration answers it missing or deleted. Configurations of one account
   * share a key and are asked once.
   */
  private async accountHolding(
    access: StoredPaymentAccess,
    customerId: string,
  ): Promise<Stripe | null> {
    const root = await this.appConfigRepo.getRootConfig(access);

    if (root.isErr()) throw root.error;
    const keys = [
      ...new Set(root.value.getAllConfigsAsList().map((config) => config.restrictedKey)),
    ];

    if (!keys.length) throw new Error("The installation has no Stripe configuration");
    for (const key of keys) {
      const stripe = this.createStripe(key);

      try {
        const customer = await stripe.customers.retrieve(customerId);

        if (!("deleted" in customer && customer.deleted)) return stripe;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }

    return null;
  }

  private async pendingReason(
    stripe: Stripe,
    customerId: string,
  ): Promise<"payment_in_progress" | "open_dispute" | null> {
    for await (const intent of stripe.paymentIntents.list({ customer: customerId, limit: 100 })) {
      if (PENDING_PAYMENT_STATES.has(intent.status)) return "payment_in_progress";
    }
    for await (const charge of stripe.charges.list({ customer: customerId, limit: 100 })) {
      if (!charge.disputed) continue;
      for await (const dispute of stripe.disputes.list({ charge: charge.id, limit: 100 })) {
        if (OPEN_DISPUTE_STATES.has(dispute.status)) return "open_dispute";
      }
    }

    return null;
  }
}
