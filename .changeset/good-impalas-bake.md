---
"saleor-app-payment-stripe": patch
---

Receipts on Saleor 3.23 and later 3.x versions can now show the brand and last four digits of a saved card when Stripe confirms payment. Previously the app skipped those details for transactions reported by webhook after a Saleor upgrade.
