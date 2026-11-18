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

§5.1 `POST /checkout` takes `{ paymentMethod }` and answers 200 `{ order }`; an empty cart returns HTTP 400 with `cart_empty`.
§5.2 An approved payment sets the order to `paid`, lowers the stock by each line quantity and empties the cart. Declined, unreachable and extra-confirmation cases leave the stock and the cart alone (order statuses `payment_declined`, `payment_timeout`, `requires_action`).
§5.3 The order object is `{ id, status, totalCents, paidCents, lines }` and `id` has the form `o-<number>`.
§5.4 `POST /admin/config` sets the payment provider URL and the payment client timeout at runtime.

### §6 Orders and payment webhooks

§6.1 `GET /orders/<id>` returns the order; an unknown id or another customer's order returns HTTP 404.
§6.2 `POST /webhooks/payment` takes `{ eventId, orderId, amountCents }`: the first time an event id is seen it adds `amountCents` to the order's `paidCents` and sets the order `paid`; a repeated event id is ignored (still 200). An unknown order returns HTTP 404.
§6.3 `paidCents` counts only money confirmed by payment webhooks; the checkout answer itself never adds to it.
