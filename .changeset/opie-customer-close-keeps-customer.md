---
"saleor-app-payment-stripe": patch
---

The OPIE account-deletion close (`POST /api/internal/customer-close`) now keeps the Stripe customer. Before, it deleted the customer. Now it detaches every payment method saved on the customer, so nothing left on file can be charged, removes the user's mapping and answers `{status: "closed"}`. The customer stays in Stripe with its payments, refunds and disputes, just as OPIE's back office keeps the contact. The holds and the `pending` and `no_customer` answers are unchanged. A customer an earlier version already deleted answers `no_customer`. The close needs PaymentMethods write (removing a saved card already uses it) and Customers, PaymentIntents, Charges and Disputes read; it no longer deletes customers.
