# Design: Order
Screen id: order
Owner: Design (a fake role). Fourth in the source hierarchy, after PRD, API spec and design notes.

## Elements
- `order-status-text`: the payment status
- `order-line-${productId}`: one line per product
- `order-total-text`: the order total
- `order-paid-text`: the webhook-confirmed paid amount
- `continue-shopping-link`: back to the catalog

## Behaviour
D1 The order screen shows the payment status, e.g. "Status: paid".
D2 The paid amount follows the payment webhook and can appear a moment after the page loads.
D3 "Continue shopping" returns to the catalog.
D4 Each order line shows the product id, the quantity and the line amount before discount and tax, e.g. "p-1003 x 1: USD 10.00".
D5 A signed-in customer can open their order page directly at `#/order/<order id>`. After an unpaid checkout that address is the only way to the order; no link leads to it. The only exception is a late approval (checkout D6).
