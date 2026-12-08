import { type Actions } from "@/generated/app-webhooks-types/transaction-cancelation-requested";

export class CancelSuccessResult {
  readonly result = "CANCEL_SUCCESS" as const;
  readonly actions: Actions = [];
  readonly message: string;

  constructor(message = "Payment intent was cancelled") {
    this.message = message;
  }
}

/**
 * Stripe released what a capture left of the authorization (see
 * `resolveReleasedAuthorizationFromStripePaymentIntent`). `actions` is null so the report leaves the
 * transaction's actions as the capture set them: the captured part can still be refunded.
 */
export class AuthorizationReleasedResult {
  readonly result = "CANCEL_SUCCESS" as const;
  readonly actions = null;
  readonly message = "Stripe released the rest of the authorization after a partial capture";
}

export class CancelFailureResult {
  readonly result = "CANCEL_FAILURE" as const;
  readonly actions: Actions = ["CANCEL"];
}
