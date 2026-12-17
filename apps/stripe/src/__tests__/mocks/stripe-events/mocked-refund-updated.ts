import type Stripe from "stripe";

import { getMockedChargeRefundUpdatedEvent } from "./mocked-charge-refund-updated";

/** The same refund as `getMockedChargeRefundUpdatedEvent`, delivered as `refund.updated`. */
export const getMockedRefundUpdatedEvent = (
  opts?: Parameters<typeof getMockedChargeRefundUpdatedEvent>[0],
): Stripe.RefundUpdatedEvent =>
  ({
    ...getMockedChargeRefundUpdatedEvent(opts),
    type: "refund.updated",
  }) as unknown as Stripe.RefundUpdatedEvent;
