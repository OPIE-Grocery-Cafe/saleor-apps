---
"saleor-app-payment-stripe": minor
---

Add the signed internal endpoint `POST /api/internal/customer-close` for OPIE account deletion. The sync service's purge calls it with `{saleor_api_url, saleor_user_id, request_id}`, signed like the authorization-status lookup with the Saleor user ID in the transaction ID's place. While the user's Stripe customer has a PaymentIntent in `requires_capture`, `processing` or `requires_action`, or an open dispute, it answers `{status: "pending", reason}` and changes nothing. Otherwise it deletes the Stripe customer (which detaches its saved cards), removes the user's mapping and answers `{status: "closed"}`. With no mapping, or a customer Stripe no longer has or reports missing at deletion, it answers `{status: "no_customer"}`, so a repeated call is safe. Each channel's restricted key needs Customers write and PaymentIntents, Charges and Disputes read.
