abstract class NonRetryableErrorWebhookResponse {
  statusCode = 400;
}

abstract class RetryableErrorWebhookResponse {
  statusCode = 500;
}

export class StripeWebhookSuccessResponse {
  readonly statusCode = 200;
  readonly message = "Ok";

  getResponse() {
    return new Response(this.message, {
      status: this.statusCode,
    });
  }
}

export class StripeWebhookMalformedRequestResponse extends NonRetryableErrorWebhookResponse {
  readonly message = "Malformed request";

  getResponse() {
    return new Response(this.message, {
      status: this.statusCode,
    });
  }
}

export class StripeWebhookAppIsNotConfiguredResponse extends NonRetryableErrorWebhookResponse {
  readonly message = "App is not configured";

  getResponse() {
    return new Response(this.message, {
      status: this.statusCode,
    });
  }
}

export class StripeWebhookSeverErrorResponse extends RetryableErrorWebhookResponse {
  readonly message = "Server error";

  getResponse() {
    return new Response(this.message, {
      status: this.statusCode,
    });
  }
}

export class StripeWebhookTransactionMissingResponse extends NonRetryableErrorWebhookResponse {
  readonly message = "Transaction is missing";

  getResponse() {
    return new Response(this.message, {
      status: this.statusCode,
    });
  }
}

/**
 * A verified event for a PaymentIntent or Refund this installation did not create (no
 * saleor_transaction_id, or another installation's saleor_app_id). Nothing to do, so Stripe is told
 * it was received; a non-2xx answer would only make Stripe retry it and eventually disable the endpoint.
 */
export class ObjectCreatedOutsideOfSaleorResponse {
  readonly statusCode = 200;
  readonly message = "Object created outside of Saleor is not processable";

  getResponse() {
    return new Response(this.message, {
      status: this.statusCode,
    });
  }
}

/**
 * A verified event for a Stripe object type the app does not handle (for example a charge).
 * Acknowledged with 200 so Stripe does not retry it.
 */
export class StripeWebhookIgnoredObjectResponse {
  readonly statusCode = 200;
  readonly message = "Object type is not handled, event ignored";

  getResponse() {
    return new Response(this.message, {
      status: this.statusCode,
    });
  }
}

export type PossibleStripeWebhookSuccessResponses =
  | StripeWebhookSuccessResponse
  | ObjectCreatedOutsideOfSaleorResponse
  | StripeWebhookIgnoredObjectResponse;

export type PossibleStripeWebhookErrorResponses =
  | StripeWebhookMalformedRequestResponse
  | StripeWebhookAppIsNotConfiguredResponse
  | StripeWebhookSeverErrorResponse
  | StripeWebhookTransactionMissingResponse;
