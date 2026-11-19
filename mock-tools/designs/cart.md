# Design: Cart
Screen id: cart
Owner: Design (a fake role). Fourth in the source hierarchy, after PRD, API spec and design notes.

## Elements
- `cart-line-${productId}`: one line per product
- `cart-line-qty-${productId}`: the quantity of that line
- `cart-line-remove-${productId}`: removes the line
- `cart-subtotal-text`: the subtotal
- `cart-discount-text`: the campaign discount
- `cart-tax-text`: the tax
- `cart-total-text`: the total
- `campaign-input`: the campaign code field
- `apply-campaign-button`: applies the code
- `campaign-error-text`: the campaign error line
- `go-to-checkout-button`: goes to checkout
- `cart-empty-text`: shown when the cart is empty

## Behaviour
D1 The cart shows subtotal, discount, tax and total, all in USD with two decimals.
D2 Removing the last line shows "Your cart is empty" and the header badge goes to 0.
D3 The campaign error is cleared on every new apply attempt.
