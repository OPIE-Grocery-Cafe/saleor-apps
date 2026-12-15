---
"saleor-app-payment-stripe": patch
---

The app now tells apart two things it used to treat as the same. When Saleor repeats an event it already took, nothing changes: it is logged as already reported. When Saleor refuses a report because the transaction already holds a different authorization, the app answers Stripe 200, logs an error naming the transaction and the PaymentIntent, and does not adjust the authorization by itself, so a person can compare the two. The app also accepts a refund update that Stripe sends as `refund.updated` and reports it to Saleor like `charge.refund.updated`; Saleor's duplicate check keeps a refund delivered both ways to one event. The events the webhook subscribes to are unchanged.
