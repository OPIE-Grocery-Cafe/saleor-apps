---
"saleor-app-payment-stripe": patch
---

Saving a card now needs the issuance time Saleor sends with the request. Before, a request without it still created a Stripe setup, stamped with the time the app received it and keyed so that a repeat could create a second one. Now the app refuses it with "Saleor sent no issuance time for this card setup" and creates nothing in Stripe; a request that has the time is handled exactly as before, and a repeat of it reuses the same setup.
