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
- `cart-badge`: the cart badge in the header, on every screen

## Behaviour
D1 While it has lines, the cart shows subtotal, discount, tax and total, all in USD with two decimals.
D2 Removing the last line shows "Your cart is empty" without the amounts and the campaign field, and the header badge goes to 0.
D3 The campaign error is cleared on every new apply attempt.
D4 The tax is 8.25 percent of the subtotal minus the discount, rounded half up to the cent; the total is the subtotal minus the discount plus the tax. Example: one Desk Lamp (USD 10.00) and no code give "Subtotal USD 10.00", "Discount USD 0.00", "Tax USD 0.83" and "Total USD 10.83".
D5 An expired code shows "This campaign has expired" and an unknown code shows "Unknown campaign code" in `campaign-error-text`; the amounts stay as they were.
D6 Applying a second code replaces the first; only the last applied code gives a discount.
D7 The badge in `cart-badge` shows the number of units in the cart (the sum of the line quantities), e.g. "2" after adding two Desk Lamps, and follows every cart change.
D8 Example data for tests: SAVE10 is a valid campaign code worth 10 percent off the subtotal (one Desk Lamp then gives "Discount USD 1.00", "Tax USD 0.74", "Total USD 9.74"); SAVE25 is another valid code, worth 25 percent (one Desk Lamp then gives "Discount USD 2.50", "Tax USD 0.62", "Total USD 8.12"); OLD20 (20 percent) expired on 2020-01-01.
