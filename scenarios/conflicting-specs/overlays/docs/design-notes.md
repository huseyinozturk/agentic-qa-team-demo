# TokenMart: Design notes (fake, for the demo)

Owner: Design (Riley Chen, a fake role). Third in the source hierarchy: it must follow the product requirements and the API specification.

### §1 Catalog screen

§1.1 Products are listed as cards with name, price and stock state; category chips sit above the list.
§1.2 The search field is at the top; the price-range and in-stock filters open in a panel.

### §2 Product detail screen

§2.1 The detail page shows name, price, stock, seller and category, with an "Add to cart" button that is disabled when the product is out of stock.
§2.2 The product page shows "Sold by <seller>" under the product name; the shop's own products show "Sold by TokenMart".

### §3 Cart screen

§3.1 Each line shows name, unit price, quantity stepper and line total; the cart total sits at the bottom and is always visible.
§3.2 A customer can put up to 99 units of one product in the cart; the stepper stops there.

### §4 Checkout screen

§4.1 The checkout shows the cart total, the campaign field, the payment method and a "Pay now" button. Card is the only payment method and is selected by default, so the button is enabled as soon as the checkout opens.

### §5 Order view

§5.1 The order view shows the payment status (pending, paid, payment_declined, payment_timeout, requires_action), the lines and the total.
§5.2 The order view shows "Tracking: <code> (<status>)" with the status in words (created, in transit, delivered, lost); without a shipment it shows "Tracking: not available".
§5.3 A delivered order can be returned within 14 days of delivery; the order view links to the return flow.
