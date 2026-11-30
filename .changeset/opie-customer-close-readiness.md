---
"saleor-app-payment-stripe": minor
---

Add the signed, read-only internal endpoint `POST /api/internal/customer-close-readiness` for OPIE account deletion (D-250). The sync service's purge asks it with `{saleor_api_url, saleor_user_id}` before its irreversible steps. It answers `{status: "clear"}`, `{status: "pending", reason}` (a PaymentIntent in `requires_capture`, `processing` or `requires_action`, or an open dispute) or `{status: "no_customer"}`, and changes nothing. The signature covers `customer-close-readiness:<saleor_user_id>` in the user ID's place, so a readiness signature cannot be replayed to `customer-close`.
