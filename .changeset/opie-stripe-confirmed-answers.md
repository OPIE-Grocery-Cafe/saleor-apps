---
"saleor-app-payment-stripe": patch
---

Stripe webhook reports and saved-card answers now count only when they name what was asked for.

- Transaction event reports: before, a report Saleor answered without an event ID (an empty or blank `transactionEvent.id`), or with a mutation error code the app doesn't know, was taken as reported and the Stripe webhook answered 200, so Stripe never retried. Now each is an error and the webhook answers 500, so Stripe retries; `alreadyProcessed` counts only with an event ID. ALREADY_EXISTS (authorization conflict), GRAPHQL_ERROR and the known input errors answer as before.
- Saving a card: before, the duplicate clean-up trusted the just-saved card as Stripe retrieved it, so an unreadable answer, or one whose creation time disagreed with the card list, could detach a copy the customer had just saved. Now an unreadable just-saved card, or one the card list doesn't show exactly once with the same creation time and fingerprint, detaches nothing, and the just-saved card itself is never detached. The card stays saved and the setup still answers SUCCESSFULLY_TOKENIZED.
- Paying with a saved card: before, a retrieve that answered with a different payment method than the one asked for could be used for the payment if it belonged to the customer. Now that answer is an error: no PaymentIntent is created.
