---
"saleor-app-payment-stripe": patch
---

A Stripe webhook event sent to an endpoint left over from an earlier installation of the app now has its signature checked with that endpoint's own signing secret before the app deletes the endpoint from Stripe. Before, any request to the old webhook URL made the app delete the endpoint and answer `200`, without checking that Stripe sent it. Now a request whose signature doesn't verify answers `400` and deletes nothing, and a verified event still deletes the old endpoint and answers `200`. A missing or unreadable configuration for the old endpoint still answers `400` and deletes nothing.
