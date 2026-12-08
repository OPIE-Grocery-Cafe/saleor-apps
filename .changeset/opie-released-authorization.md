---
"saleor-app-payment-stripe": patch
---

When Saleor captures less than it authorized, the app now also reports the remainder Stripe released, so Saleor no longer shows it as authorized. A new `report-released-authorizations` script (dry run unless `--apply`) reports the same for captures made before this change, and for cancellations Saleor never heard about.
