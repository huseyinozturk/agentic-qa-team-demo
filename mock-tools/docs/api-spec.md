# TokenMart: API specification (fake, for the demo)

Owner: Backend team (Sam Rivera, a fake role). Second in the source hierarchy: it must follow the product requirements.

### §1 One-time codes

§1.1 `POST /otp/request` sends a 6-digit code to the e-mail. `POST /otp/verify` checks it and returns a session token.
§1.2 A code is valid for 10 minutes after delivery.
§1.3 A wrong code returns HTTP 401 and does not create a session.

### §2 Catalog

§2.1 `GET /categories` lists categories; `GET /products` lists products and takes `category`, `q`, `inStockOnly`, `minPriceCents`, `maxPriceCents`, `page` and `pageSize`.
§2.2 `q` matches the product name, case-insensitive, substring. Results are ordered by product id ascending; the default page size is 10 and the maximum is 100. The response carries `items`, `total`, `page` and `pageSize`, and `inStockOnly=true` keeps only products with stock above zero.
§2.3 A product record contains `id`, `name`, `priceCents`, `stock`, `seller` and `category`.

### §3 Cart

§3.1 The cart is server-side per customer: `POST /cart/items` adds a product and quantities add up per product; `DELETE /cart/items/<productId>` removes the line.
§3.2 Adding more than 10 units of one product returns HTTP 400 with `quantity_limit`; adding more units than the stock holds returns HTTP 409 with `insufficient_stock`.

### §4 Campaigns

§4.1 `POST /cart/campaign` applies a campaign code to the cart.
§4.2 An unknown campaign code returns HTTP 404 with `campaign_unknown`; an expired one returns HTTP 400 with `campaign_expired`.

### §5 Checkout

§5.1 `POST /checkout` creates an order when the payment provider approves the charge.
§5.2 Orders over 50 USD get shipping fee 0; otherwise the fee is 500 cents.
§5.3 A declined payment returns HTTP 402 and no order is created.

### §6 Orders

§6.1 `GET /orders` lists a customer's orders, newest first.
§6.2 `GET /orders/<id>` returns status, items, totals and, once shipped, the tracking code.

### §7 Returns

§7.1 `POST /orders/<id>/return` starts a return within 30 days of delivery; a later request returns HTTP 400.
