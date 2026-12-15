---
"saleor-app-payment-stripe": patch
---

Card payments on Saleor 3.23 and later now keep the card's brand and last four digits. Before, the app sent them from Stripe's webhook events only on Saleor 3.22, so on later versions a saved-card payment's transaction had no card details and receipts couldn't name the card. After, every Saleor version from 3.22 on gets them with the authorization and the charge whenever the app can read the payment method from Stripe; when that read fails, the event is still reported, without them.
