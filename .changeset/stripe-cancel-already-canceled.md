---
"saleor-app-payment-stripe": patch
---

A cancel request for a PaymentIntent that Stripe has already canceled now answers `CANCEL_SUCCESS`. Stripe cancels an uncaptured card authorization by itself after 7 days, and the app reports that as `CANCEL_SUCCESS`. A later cancel request (for example, when the order is cancelled) was refused by Stripe with `payment_intent_unexpected_state`, and the app answered `CANCEL_FAILURE`. Saleor counts a newer `CANCEL_FAILURE` over a `CANCEL_SUCCESS` with the same `pspReference`, so the order showed its whole amount as authorized again. Now the app reads the PaymentIntent when Stripe refuses this way. If it is `canceled`, the app answers `CANCEL_SUCCESS` for the PaymentIntent's amount with no time, so Saleor reuses the earlier event, or records a new one at the current time. Every other refusal still answers `CANCEL_FAILURE` as before. Transactions that already show the wrong amount are not fixed by this change.
