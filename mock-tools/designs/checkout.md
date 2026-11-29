# Design: Checkout
Screen id: checkout
Owner: Design (a fake role). Fourth in the source hierarchy, after PRD, API spec and design notes.

## Elements
- `checkout-total-text`: the total to pay
- `payment-method-select`: the payment method (card, the only one, selected by default)
- `pay-button`: pays
- `checkout-error-text`: the payment error line

## Behaviour
D1 The checkout screen shows the total and the "Pay now" button.
D2 The pay button is disabled while a payment request is running, and a second click is ignored.
D3 A declined payment shows "Payment declined" and stays on the checkout; a paid order goes to the order screen.
D4 A payment that times out shows "Payment timed out, please try again" and a payment that needs extra confirmation shows "Extra verification required" in `checkout-error-text`; both stay on the checkout.
D5 Paying with an empty cart shows "Your cart is empty", and paying when the stock no longer covers the cart shows "Not enough stock", both in `checkout-error-text`.
