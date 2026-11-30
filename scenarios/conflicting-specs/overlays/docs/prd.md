# TokenMart: Product Requirements (fake, for the demo)

Owner: Product (Jordan Lee, a fake role). This is the highest-ranked source; the API specification and design notes must follow it.

### §1 Sign-in

§1.1 A user signs in with an e-mail address and a 6-digit one-time code sent to it. A code works only once: after a successful sign-in it is refused like a wrong one. A code works only for the e-mail address it was sent to.
§1.2 A one-time code is valid for 10 minutes after it is delivered. The user may request a new code at any time. A new code does not end an older one: an unused older code stays valid for its own 10 minutes. An expired code is refused like a wrong one.
§1.3 A wrong code shows an error and keeps the user on the sign-in screen.

### §2 Catalog and search

§2.1 A user can browse products and filter them by category.
§2.2 Search matches product names and categories and answers within 2 seconds. A search runs within the selected category: the list shows only products of that category whose name or category matches the text.
§2.3 A category can be filtered by price range and in-stock only.
§2.4 The search text, the filters and the page of the list are kept when the user opens a product and comes back to the list.

### §3 Product detail

§3.1 A product detail shows name, price, stock count and seller.
§3.2 A product that is out of stock cannot be added to the cart.
§3.3 Some products are sold by third-party sellers; the catalog imports them from the sellers' feeds.
§3.4 The product page says who sells a product: "Sold by <seller>"; products sold by the shop itself say "Sold by TokenMart".

### §4 Cart

§4.1 A signed-in user can add products to the cart, change a quantity by adding more units of the same product, and remove a line. A signed-out user who tries to add a product is sent to sign in.
§4.2 The cart holds at most 10 units of one product.
§4.3 While the cart has lines, it shows the subtotal (the sum of the line totals, at the products' current prices), the campaign discount, the tax and the total, and they are always visible: no panel hides them, and they scroll with the page. An empty cart shows no amounts.
§4.4 The tax is 8.25 percent of the subtotal after the campaign discount, rounded half up to the cent; the total is the subtotal minus the discount plus the tax.
§4.5 The header shows a cart badge with the number of units in the cart (the sum of the line quantities); it follows every cart change.

### §5 Campaign codes

§5.1 A campaign code is entered in the cart and gives a fixed percent off the cart subtotal; the discount is rounded half up to the cent.
§5.2 Only one campaign code can be applied to an order; applying another code replaces the first.
§5.3 An expired campaign code is rejected with a clear message.

### §6 Checkout and payment

§6.1 Checkout takes a card payment method and creates the order from the cart's lines and total. The stock is checked again before the payment: when it no longer covers a line, nothing is charged, no order is created and the cart is kept.
§6.2 An approved payment pays the order, lowers the stock by the bought quantities and empties the cart.
§6.3 A declined payment leaves the order unpaid (status payment_declined) and the cart is kept.
§6.4 When the payment provider cannot be reached in time, the order stays unpaid (status payment_timeout) and the cart is kept. After a payment_timeout, the customer cannot start another payment until the result of the first one is known. When the customer tries to pay again, the shop asks the payment provider for that result; a payment webhook can also report it. While the result is unknown, the checkout is refused with a clear message and nothing is charged. If the first payment was not approved, the customer can pay again. If it was approved, its order becomes paid, its units and its campaign code leave the cart, and the customer is not charged again for them; products added later stay in the cart. If the stock covers every line, the stock is lowered and a shipment is requested, as after any approved payment. Otherwise the stock stays as it is, no shipment is requested, and the order page says the tracking is not available.
§6.5 A payment that needs extra confirmation leaves the order in status requires_action and the cart is kept.
§6.6 Orders over 50 USD ship free; below that a flat 5 USD shipping fee is added at checkout.
§6.7 A delivered order can be returned within 30 days of delivery; a refund goes back to the original payment method.

### §7 Orders

§7.1 An order shows its payment status: pending, paid, payment_declined, payment_timeout, requires_action. It is pending only while its payment request is running, so a finished checkout never leaves it pending.
§7.2 The paid amount on an order counts only money confirmed by a payment webhook; a repeated confirmation is ignored. A confirmation can arrive before or after the checkout answers.
§7.3 An order paid at the checkout gets a shipment with a tracking code from the carrier; the order page shows the tracking code and its current status: created, in transit, delivered, lost. An order that only a later payment confirmation sets to paid gets no shipment, unless it was payment_timeout (§6.4).
§7.4 A problem with the carrier never stops an order from being paid. When no shipment could be created, the order page says the tracking is not available; when the carrier cannot be reached later, the page keeps showing the last known tracking status.
