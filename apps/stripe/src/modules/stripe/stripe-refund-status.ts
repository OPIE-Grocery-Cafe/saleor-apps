import { z } from "zod";

const StripeRefundStatusSchema = z
  .enum(["pending", "succeeded", "failed", "canceled", "requires_action"])
  .brand("StripeRefundStatus");

export const createStripeRefundStatus = (raw: string | null) => StripeRefundStatusSchema.parse(raw);

/**
 * The refund's status when it is one the app can report, else null (a missing status, or one this
 * app doesn't know). Never throws.
 */
export const parseStripeRefundStatus = (raw: unknown): StripeRefundStatus | null => {
  const result = StripeRefundStatusSchema.safeParse(raw);

  return result.success ? result.data : null;
};

export type StripeRefundStatus = z.infer<typeof StripeRefundStatusSchema>;
