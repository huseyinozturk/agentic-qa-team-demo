# TokenMart: Design notes (fake, for the demo)

Owner: Design (Riley Chen, a fake role). Third in the source hierarchy: it must follow the product requirements and the API specification.

### §1 Catalog screen

§1.1 Products are listed as cards with name, price and stock state; the category filter sits above the list (a drop-down on the web, chips on mobile).
§1.2 The search field is at the top; the in-stock filter and the minimum and maximum price fields (USD, both ends included) sit next to the category filter and are always visible, with no separate panel.
§1.3 Opening a product and coming back with "Back to products" keeps the search text, the filters and the page of the list.

### §2 Product detail screen

§2.1 The detail page shows name, price, stock and seller, with an "Add to cart" button that is disabled when the product is out of stock.
§2.2 The product page shows "Sold by <seller>" under the product name; the shop's own products show "Sold by TokenMart".

### §3 Cart screen

§3.1 Each line shows name, unit price, quantity stepper and line total; while the cart has lines, the subtotal, discount, tax and total sit below the lines and are always visible (no panel hides them; they scroll with the page), with the campaign code field and its "Apply" button under them.
§3.2 A customer can put up to 99 units of one product in the cart; the stepper stops there.

### §4 Checkout screen

§4.1 The checkout shows the cart total (with any campaign discount already applied in the cart), the payment method and a "Pay now" button; it has no campaign field. Card is the only payment method and is selected by default, so the button is enabled as soon as the checkout opens.

### §5 Order view

§5.1 The order view shows the payment status (pending, paid, payment_declined, payment_timeout, requires_action), the lines (product id, quantity and line amount), the total and the paid amount.
§5.2 The order view shows "Tracking: <code> (<status>)" with the status in words (created, in transit, delivered, lost); without a shipment it shows "Tracking: not available".
§5.3 A delivered order can be returned within 14 days of delivery; the order view links to the return flow.
