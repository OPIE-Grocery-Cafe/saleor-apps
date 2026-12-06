---
"saleor-app-payment-stripe": patch
---

A charge request for less than $0.50 USD is now refused before Stripe is called. Before, the app sent it to Stripe, which rejects captures under its $0.50 minimum. Now the charge fails at once with the code `amount_below_minimum`. OPIE covers these small amounts through sync finalization, so do not capture them from the Dashboard. Charges of $0.50 or more are captured exactly as before.
