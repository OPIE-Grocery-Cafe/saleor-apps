import { err, ok, type Result } from "neverthrow";
import { type Client } from "urql";

import {
  type PaymentMethodDetailsInput,
  type TransactionActionEnum,
  TransactionEventReportDocument,
  TransactionEventReportWithPaymentDetailsDocument,
  type TransactionEventTypeEnum,
} from "@/generated/graphql";
import { BaseError } from "@/lib/errors";
import { createLogger } from "@/lib/logger";
import { type SaleorMoney } from "@/modules/saleor/saleor-money";
import { type StripePaymentIntentId } from "@/modules/stripe/stripe-payment-intent-id";

import { type StripeRefundId } from "../stripe/stripe-refund-id";

export type TransactionEventReportInput = {
  transactionId: string;
  message: string;
  amount: SaleorMoney;
  pspReference: StripePaymentIntentId | StripeRefundId;
  time: string;
  type: TransactionEventTypeEnum;
  actions: TransactionActionEnum[] | null;
  externalUrl: string;
  saleorPaymentMethodDetailsInput: PaymentMethodDetailsInput | null;
};

export type PossibleTransactionEventReportErrors = InstanceType<typeof AlreadyReportedError>;

export type TransactionEventReportResultResult = {
  createdEventId: string;
};

const AlreadyReportedError = BaseError.subclass("TransactionEventReporter.AlreadyReportedError", {
  props: {
    _internalName: "TransactionEventReporter.AlreadyReportedError",
  },
});

/**
 * Saleor refused the report with ALREADY_EXISTS: a transaction event of this type is already on the
 * transaction, but not this one (`alreadyProcessed` is the answer for a repeat of the same event).
 * For an authorization it means Saleor holds a different AUTHORIZATION_SUCCESS than the one Stripe
 * reports now, which a person has to look at.
 */
const AuthorizationConflictError = BaseError.subclass(
  "TransactionEventReporter.AuthorizationConflictError",
  {
    props: {
      _internalName: "TransactionEventReporter.AuthorizationConflictError",
    },
  },
);

const GraphqlError = BaseError.subclass("TransactionEventReporter.GraphqlError", {
  props: {
    _internalName: "TransactionEventReporter.GraphqlError",
  },
});

const UnhandledError = BaseError.subclass("TransactionEventReporter.UnhandledError", {
  props: {
    _internalName: "TransactionEventReporter.UnhandledError",
  },
});

const ServerError = BaseError.subclass("TransactionEventReporter.ServerError", {
  props: {
    _internalName: "TransactionEventReporter.ServerError",
  },
});

export const TransactionEventReporterErrors = {
  AlreadyReportedError,
  AuthorizationConflictError,
  GraphqlError,
  UnhandledError,
  ServerError,
};

export interface ITransactionEventReporter {
  reportTransactionEvent(
    input: TransactionEventReportInput,
  ): Promise<Result<TransactionEventReportResultResult, PossibleTransactionEventReportErrors>>;
}

export class TransactionEventReporter implements ITransactionEventReporter {
  private gqlClient: Pick<Client, "mutation">;
  private logger = createLogger("TransactionEventReporter");

  constructor(deps: { graphqlClient: Pick<Client, "mutation"> }) {
    this.gqlClient = deps.graphqlClient;
  }

  async reportTransactionEvent(
    input: TransactionEventReportInput,
  ): Promise<Result<TransactionEventReportResultResult, PossibleTransactionEventReportErrors>> {
    try {
      const mutationResult = await this.gqlClient.mutation(
        input.saleorPaymentMethodDetailsInput
          ? TransactionEventReportWithPaymentDetailsDocument
          : TransactionEventReportDocument,
        {
          transactionId: input.transactionId,
          message: input.message,
          pspReference: input.pspReference,
          time: input.time,
          type: input.type,
          externalUrl: input.externalUrl,
          amount: input.amount.amount,
          availableActions: input.actions,
          paymentMethodDetails: input.saleorPaymentMethodDetailsInput,
        },
      );

      const { data, error } = mutationResult;

      if (error) {
        return err(
          new ServerError("Server error while reporting transaction event", {
            cause: error,
          }),
        );
      }

      const mutationErrors = data?.transactionEventReport?.errors ?? [];

      if (mutationErrors.length > 0) {
        const hasMoreThanOneError = mutationErrors.length > 1;

        if (hasMoreThanOneError) {
          this.logger.warn(
            "TransactionEventReport mutation has more than one GraphQL error - handling the first one",
            { codes: mutationErrors.map((error) => error.code), errors: mutationErrors },
          );
        }
        const mutationError = mutationErrors[0];

        switch (mutationError.code) {
          case "ALREADY_EXISTS": {
            return err(
              new AuthorizationConflictError(
                "Saleor already has a transaction event of this type",
                {
                  cause: BaseError.normalize(mutationError),
                },
              ),
            );
          }
          case "GRAPHQL_ERROR": {
            return err(
              new GraphqlError("Error reporting transaction event", {
                cause: BaseError.normalize(mutationError),
              }),
            );
          }
          case "INVALID":
          case "NOT_FOUND":
          case "INCORRECT_DETAILS":
          case "REQUIRED": {
            return err(
              new UnhandledError("Error reporting transaction event", {
                cause: BaseError.normalize(mutationError),
              }),
            );
          }
          default: {
            // A code this app doesn't know: the report did not count, even with an event in the answer.
            return err(
              new UnhandledError("Error reporting transaction event: unknown error code", {
                cause: BaseError.normalize(mutationError),
              }),
            );
          }
        }
      }

      // A report counts only when Saleor names the event it recorded.
      const eventId: unknown = data?.transactionEventReport?.transactionEvent?.id;

      if (typeof eventId !== "string" || eventId.trim() === "") {
        return err(new UnhandledError("Error reporting transaction event: missing resolved data"));
      }

      if (data?.transactionEventReport?.alreadyProcessed) {
        return err(new AlreadyReportedError(`Event already reported: ${eventId}`));
      }

      return ok({
        createdEventId: eventId,
      });
    } catch (e) {
      return err(
        new GraphqlError("Error reporting transaction event", {
          cause: e,
        }),
      );
    }
  }
}
