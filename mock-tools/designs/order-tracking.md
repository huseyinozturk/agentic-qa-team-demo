# Design: Order tracking
Screen id: order-tracking
Owner: Design (a fake role). Fourth in the source hierarchy, after PRD, API spec and design notes.

## Elements
- `order-tracking-text`: the tracking line on the order screen
- `order-status-text`: the payment status on the same screen
- `order-total-text`: the order total on the same screen
- `continue-shopping-link`: back to the catalog

## Behaviour
D1 With a shipment the tracking line reads "Tracking: <code> (<status>)" with the status in words: created, in transit, delivered, lost.
D2 Without a shipment the tracking line reads "Tracking: not available".
D3 The tracking status only moves forward: created, then in transit, then delivered (or lost).
