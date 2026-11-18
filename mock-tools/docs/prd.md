# TokenMart: Product Requirements (fake, for the demo)

Owner: Product (Jordan Lee, a fake role). This is the highest-ranked source; the API specification and design notes must follow it.

### §1 Sign-in

§1.1 A user signs in with an e-mail address and a 6-digit one-time code sent to it.
§1.2 A one-time code is valid for 10 minutes after it is delivered. The user may request a new code at any time.
§1.3 A wrong code shows an error and keeps the user on the sign-in screen.

### §2 Catalog and search

§2.1 A user can browse products grouped by category.
§2.2 Search matches product names and categories and answers within 2 seconds.
§2.3 A category can be filtered by price range and in-stock only.

### §3 Product detail

§3.1 A product detail shows name, price, stock count, seller and category.
§3.2 A product that is out of stock cannot be added to the cart.

### §4 Cart

§4.1 A signed-in user can add products to the cart and change quantities.
§4.2 The cart holds at most 10 units of one product.
§4.3 The cart shows the subtotal (the sum of the line totals), the campaign discount, the tax and the total, and they are always visible.

### §5 Campaign codes

§5.1 A campaign code gives a fixed percent off the cart subtotal.
§5.2 Only one campaign code can be applied to an order.
§5.3 An expired campaign code is rejected with a clear message.

### §6 Checkout and payment

§6.1 Checkout takes a delivery address and a card payment.
§6.2 Orders over 50 USD ship free; below that a flat 5 USD shipping fee is added.
§6.3 A declined payment shows an error and no order is created.

### §7 Orders and shipment tracking

§7.1 An order shows its status: placed, shipped, delivered.
§7.2 A shipped order shows a tracking code and the latest scan.

### §8 Returns

§8.1 A delivered order can be returned within 30 days of delivery.
§8.2 A refund goes back to the original payment method.

### §9 Profile

§9.1 A signed-in user can sign out. After signing out, the previous session cannot read order data.
