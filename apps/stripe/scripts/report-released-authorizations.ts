import { parseArgs } from "node:util";

import { findInstallationId } from "@saleor/postgres-persistence";
import { scrubSensitiveEventData } from "@saleor/sentry-utils/scrub-sensitive-event-data";
import * as Sentry from "@sentry/nextjs";
import Stripe from "stripe";
import { z } from "zod";

import { env } from "@/lib/env";
import { createInstrumentedGraphqlClient } from "@/lib/graphql-client";
import { saleorApp } from "@/lib/saleor-app";
import { appConfigRepoImpl } from "@/modules/app-config/repositories/app-config-repo-impl";
import { getStripePostgresPool } from "@/modules/postgres/postgres";
import { createSaleorApiUrl } from "@/modules/saleor/saleor-api-url";
import { TransactionEventReporter } from "@/modules/saleor/transaction-event-reporter";
import { StripeClient } from "@/modules/stripe/stripe-client";
import {
  ReleasedAuthorizationBackfill,
  type ReleasedAuthorizationOutcome,
  type ReleasedAuthorizationResult,
  type SaleorTransactionState,
} from "@/modules/transactions-recording/released-authorization-backfill";

import { createMigrationScriptLogger } from "./migration-logger";

/**
 * OPI-415: reports to Saleor the authorization Stripe released but the app never reported (see
 * `ReleasedAuthorizationBackfill`), for every transaction the app recorded.
 *
 * Dry run unless `--apply`. `--payment-intent pi_…` (repeatable) limits it to those PaymentIntents.
 * Exits 1 when any report failed or anything could not be read.
 */

const {
  values: { apply, "payment-intent": onlyPaymentIntents },
} = parseArgs({
  options: {
    apply: { type: "boolean", default: false },
    "payment-intent": { type: "string", multiple: true },
  },
});

const logger = createMigrationScriptLogger("ReportReleasedAuthorizations");

Sentry.init({
  dsn: env.NEXT_PUBLIC_SENTRY_DSN,
  environment: env.ENV,
  includeLocalVariables: false,
  beforeSend: scrubSensitiveEventData,
  skipOpenTelemetrySetup: true,
  ignoreErrors: [],
  integrations: [],
});

const TransactionQuery = `
  query ReleasedAuthorizationTransaction($id: ID!) {
    transaction(id: $id) {
      authorizedAmount { amount currency }
      events { type pspReference amount { amount } }
    }
  }
`;

const TransactionResponse = z.object({
  transaction: z
    .object({
      authorizedAmount: z.object({ amount: z.number(), currency: z.string() }),
      events: z.array(
        z.object({
          type: z.string(),
          pspReference: z.string().nullable(),
          amount: z.object({ amount: z.number() }).nullable(),
        }),
      ),
    })
    .nullable(),
});

/** Outcomes that leave nothing for a person to look at. */
const QUIET_OUTCOMES: ReadonlySet<ReleasedAuthorizationOutcome> =
  new Set<ReleasedAuthorizationOutcome>(["nothing_authorized", "live"]);
const FAILED_OUTCOMES: ReadonlySet<ReleasedAuthorizationOutcome> =
  new Set<ReleasedAuthorizationOutcome>(["failed", "missing_in_saleor", "missing_in_stripe"]);
const CONCURRENCY = 5;

const isResourceMissing = (error: unknown) =>
  error instanceof Stripe.errors.StripeInvalidRequestError && error.code === "resource_missing";

const run = async () => {
  logger.info(apply ? "Reporting released authorizations" : "Dry run: nothing will be reported");

  const installations = await saleorApp.apl.getAll();
  const pool = getStripePostgresPool();
  const counts = new Map<ReleasedAuthorizationOutcome, number>();
  let unreadable = 0;

  for (const authData of installations) {
    const access = {
      saleorApiUrl: createSaleorApiUrl(authData.saleorApiUrl),
      appId: authData.appId,
    };

    if (access.saleorApiUrl.isErr()) {
      logger.error("Skipping an installation with an invalid Saleor API URL", {
        saleorApiUrl: authData.saleorApiUrl,
      });
      unreadable += 1;
      continue;
    }
    const saleorApiUrl = access.saleorApiUrl.value;
    const installationId = await findInstallationId(pool, "stripe", {
      saleorApiUrl,
      appId: authData.appId,
    });
    const rootConfig = await appConfigRepoImpl.getRootConfig({
      saleorApiUrl,
      appId: authData.appId,
    });

    if (!installationId || rootConfig.isErr()) {
      logger.error("Skipping an installation whose records or configuration cannot be read", {
        saleorApiUrl,
      });
      unreadable += 1;
      continue;
    }

    const stripeClients = [
      ...new Set(rootConfig.value.getAllConfigsAsList().map((config) => config.restrictedKey)),
    ].map((key) => StripeClient.createFromRestrictedKey(key).nativeClient);
    const graphqlClient = createInstrumentedGraphqlClient({
      saleorApiUrl,
      token: authData.token,
    });

    const backfill = new ReleasedAuthorizationBackfill({
      reporter: new TransactionEventReporter({ graphqlClient }),
      getSaleorTransaction: async (id): Promise<SaleorTransactionState | null> => {
        const response = await graphqlClient.query(TransactionQuery, { id }).toPromise();

        if (response.error) throw response.error;
        const { transaction } = TransactionResponse.parse(response.data);

        return transaction
          ? {
              authorized: transaction.authorizedAmount,
              events: transaction.events.map((event) => ({
                type: event.type,
                pspReference: event.pspReference,
                amount: event.amount?.amount ?? 0,
              })),
            }
          : null;
      },
      // A PaymentIntent belongs to one Stripe account: try each configured key until one has it.
      getPaymentIntent: async (id) => {
        for (const stripe of stripeClients) {
          try {
            return await stripe.paymentIntents.retrieve(id);
          } catch (error) {
            if (!isResourceMissing(error)) throw error;
          }
        }

        return null;
      },
    });

    const rows = await pool.query<{ payment_intent_id: string; saleor_transaction_id: string }>(
      `SELECT payment_intent_id, saleor_transaction_id
         FROM stripe.recorded_transactions
        WHERE installation_id = $1
        ORDER BY payment_intent_id`,
      [installationId],
    );
    const candidates = rows.rows
      .filter(
        (row) => !onlyPaymentIntents?.length || onlyPaymentIntents.includes(row.payment_intent_id),
      )
      .map((row) => ({
        paymentIntentId: row.payment_intent_id,
        saleorTransactionId: row.saleor_transaction_id,
      }));

    logger.info(`Checking ${candidates.length} recorded transactions`, { saleorApiUrl });

    for (let index = 0; index < candidates.length; index += CONCURRENCY) {
      const results = await Promise.all(
        candidates.slice(index, index + CONCURRENCY).map((candidate) =>
          backfill.repair(candidate, { apply: apply ?? false }).catch(
            (error: unknown): ReleasedAuthorizationResult => ({
              ...candidate,
              outcome: "failed",
              error: error instanceof Error ? error.message : String(error),
            }),
          ),
        ),
      );

      for (const result of results) {
        counts.set(result.outcome, (counts.get(result.outcome) ?? 0) + 1);
        if (!QUIET_OUTCOMES.has(result.outcome)) logger.info(result.outcome, { ...result });
      }
    }
  }

  logger.info("Summary", { apply: apply ?? false, unreadable, ...Object.fromEntries(counts) });

  const failures = [...counts].reduce(
    (sum, [outcome, count]) => (FAILED_OUTCOMES.has(outcome) ? sum + count : sum),
    unreadable,
  );

  await pool.end();

  return { failures };
};

run()
  .then(({ failures }) => {
    if (failures > 0) process.exit(1);
  })
  .catch(async (error) => {
    logger.error("Fatal error while reporting released authorizations", { error: error });
    Sentry.captureException(error);
    await Sentry.flush(5000);
    process.exit(1);
  });
