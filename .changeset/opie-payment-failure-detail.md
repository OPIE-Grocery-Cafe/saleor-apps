---
"saleor-app-payment-stripe": patch
---

A failed Stripe payment now reports Stripe's error type, code, decline code and wallet on the Saleor transaction event and in the app log, so a declined Google Pay or card payment can be diagnosed without Stripe Dashboard access.
