---
---

The Stripe app's legacy-webhook tests no longer call Stripe if a regression lets an unverified event reach endpoint removal; the tests mock that removal by default.
