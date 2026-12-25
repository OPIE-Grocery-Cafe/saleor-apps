---
"saleor-app-payment-stripe": patch
---

A saved-card removal, a finished card setup and a webhook's card details now count only for the Stripe object asked about.

- Removing a saved card: before, the app trusted Stripe's read and detach answers without checking which card they named, and answered SUCCESSFULLY_DELETED after any detach that didn't throw. Now a read naming another card is an error and nothing is detached. After a detach, the removal counts only when the detach answer names the requested card with `customer: null`, or a fresh read shows it detached or gone; a read that still shows it attached, shows it owned by another customer, or names another card, is an error.
- Finishing a card setup: before, a SetupIntent read naming another SetupIntent could finish the setup and remove earlier copies of a card. Now that answer is an error, and no earlier copy is removed.
- Stripe webhooks: before, a PaymentIntent read for card details that named another PaymentIntent gave the report that PaymentIntent's card brand and last four digits. Now the event is still reported, without card details.
