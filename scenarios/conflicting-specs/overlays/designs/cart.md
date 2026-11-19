# Design: Cart
Screen id: cart
Owner: Design (a fake role). Fourth in the source hierarchy, after PRD, API spec and design notes.

## Elements
- `cart-badge`: the unit count in the header
- `cart-total-text`: the total at the bottom
- `cart-subtotal-text`: the subtotal
- `go-to-checkout-button`: goes to checkout
- `cart-line-remove-${productId}`: removes a line

## Behaviour
D1 The cart badge shows the number of units in the cart.
D2 The quantity stepper allows up to 99 units of one product before stopping.
D3 The total is always visible at the bottom of the cart screen.
