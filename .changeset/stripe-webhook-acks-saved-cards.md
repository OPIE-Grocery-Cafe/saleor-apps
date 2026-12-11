---
"saleor-app-payment-stripe": patch
---

Stripe webhook events that the app has nothing to do with are now acknowledged with `200` instead of an error. This covers an event for a PaymentIntent or Refund that has no `saleor_transaction_id`, or that belongs to another Saleor installation, and an event for an object type the app does not handle, such as a charge. Before, the app answered `400`, or `500` for an unhandled object type, so Stripe kept retrying these events for days and could disable the webhook endpoint. They are now logged and acknowledged. A bad signature, a missing or unreadable configuration, and an unknown transaction still answer `400`, and a failed report to Saleor still answers `500` so that Stripe retries it.

Saved cards: a customer with more than 100 saved cards now sees all of them, and saving a card again detaches earlier copies of it on every page of the list. If any page can't be read, no copy is detached. Removing a saved card that is already detached, or that Stripe no longer has, now answers `SUCCESSFULLY_DELETED` instead of failing. Two removals of the same card at the same time both succeed. Removing another customer's card is still refused.
