import { type Actions } from "@/generated/app-webhooks-types/transaction-charge-requested";

/*
 * Stripe's error codes for a failed PaymentIntent, carried on the Saleor event so a decline can be
 * diagnosed without Stripe Dashboard access. Only code-shaped values are kept: nothing a customer
 * typed or a card detail can reach the message.
 */
export type PaymentFailureDetail = {
  type?: string | null;
  code?: string | null;
  declineCode?: string | null;
  wallet?: string | null;
  paymentMethodType?: string | null;
};

export type SanitizedPaymentFailureDetail = {
  type?: string;
  code?: string;
  declineCode?: string;
  wallet?: string;
  paymentMethodType?: string;
};

const CODE_SHAPE = /^[a-z0-9_]{1,64}$/;

const DETAIL_PARTS: Array<[keyof SanitizedPaymentFailureDetail, string]> = [
  ["type", "type"],
  ["code", "code"],
  ["declineCode", "decline"],
  ["wallet", "wallet"],
  ["paymentMethodType", "method"],
];

const BASE_MESSAGE = "Payment intent failed";

export const sanitizePaymentFailureDetail = (
  detail: PaymentFailureDetail | undefined,
): SanitizedPaymentFailureDetail => {
  const sanitized: SanitizedPaymentFailureDetail = {};

  for (const [key] of DETAIL_PARTS) {
    const value = detail?.[key];

    if (typeof value === "string" && CODE_SHAPE.test(value)) {
      sanitized[key] = value;
    }
  }

  return sanitized;
};

const buildFailureMessage = (detail: PaymentFailureDetail | undefined): string => {
  const sanitized = sanitizePaymentFailureDetail(detail);
  const parts = DETAIL_PARTS.flatMap(([key, label]) =>
    sanitized[key] ? [`${label} ${sanitized[key]}`] : [],
  );

  return parts.length ? `${BASE_MESSAGE} (${parts.join(", ")})` : BASE_MESSAGE;
};

export class ChargeFailureResult {
  readonly result = "CHARGE_FAILURE" as const;
  readonly actions: Actions = ["CHARGE"];
  readonly message: string;

  constructor(detail?: PaymentFailureDetail) {
    this.message = buildFailureMessage(detail);
  }
}

export class AuthorizationFailureResult {
  readonly result = "AUTHORIZATION_FAILURE" as const;
  readonly actions: Actions = ["CANCEL"];
  readonly message: string;

  constructor(detail?: PaymentFailureDetail) {
    this.message = buildFailureMessage(detail);
  }
}
