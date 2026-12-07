---
"saleor-app-payment-stripe": patch
---

The Stripe restricted key, publishable key and webhook secret validators no longer send any part of a stored value to Sentry. An unexpected format is still reported, as a warning with a fixed message only.
