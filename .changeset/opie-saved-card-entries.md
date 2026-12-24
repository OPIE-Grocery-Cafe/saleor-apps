---
"saleor-app-payment-stripe": patch
---

Before, the saved-card list and the duplicate-card clean-up trusted every entry on Stripe's card pages; now an entry that is not a readable card of the customer makes the list unavailable and detaches nothing. Before, a non-terminal PaymentIntent event could overwrite a recorded succeeded or canceled status; now a recorded terminal status only accepts a replay of itself.
