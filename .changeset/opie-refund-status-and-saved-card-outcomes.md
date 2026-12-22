---
"saleor-app-payment-stripe": patch
---

Refund events and saved cards no longer act on answers the app can't read:

- A `refund.updated` or `charge.refund.updated` event whose refund status is missing or unknown used to throw and reach the webhook's unhandled-error path. It now answers 500 with nothing reported to Saleor, so Stripe retries it.
- Removing a saved card that Stripe returned without a readable customer used to answer `SUCCESSFULLY_DELETED`. It now fails (500) without detaching anything; `customer: null` still counts as already removed.
- Finishing a card setup whose just-saved card Stripe no longer has used to report the card saved. It now answers `FAILED_TO_TOKENIZE` ("This card is no longer saved").
- A card page without a `data` list or a boolean `has_more` used to be read as complete. It now counts as unreadable: the card list fails instead of answering part of the cards, and no earlier copy of a card is detached.
