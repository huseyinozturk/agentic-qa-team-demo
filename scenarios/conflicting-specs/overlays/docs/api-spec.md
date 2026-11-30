# TokenMart: API specification (fake, for the demo)

Owner: Backend team (Sam Rivera, a fake role). Second in the source hierarchy: it must follow the product requirements.

### §1 One-time codes

§1.1 `POST /otp/request` sends a 6-digit code to the e-mail. `POST /otp/verify` checks it and returns a session token as `{ token }`. The cart, checkout and order calls send it as `Authorization: Bearer <token>`; without a valid token they return HTTP 401 with `unauthorized`.
§1.2 A code is valid for 10 minutes after delivery; a new request starts a new 10 minutes. An expired code returns HTTP 401 with `invalid_code`, like a wrong one, and does not create a session.
§1.3 A wrong code, a code that was already used and a code sent to another e-mail return HTTP 401 with `invalid_code` and do not create a session.

### §2 Catalog

§2.1 `GET /categories` answers `{ items }`, where each category has an `id` and a `name` (for example `garden` and `Garden`). `GET /products` lists products and takes `category` (a category id, not a name), `q`, `inStockOnly`, `minPriceCents` and `maxPriceCents` (both ends included), `page` and `pageSize`. `GET /products/<id>` returns one product; an unknown id returns HTTP 404 with `not_found`.
§2.2 `q` matches the product name or the name of its category, case-insensitive, substring. Results are ordered by product id ascending; the default page size is 10 and the maximum is 100 (a larger `pageSize` is lowered to 100). The response carries `items`, `total`, `page` and `pageSize`, and `inStockOnly=true` keeps only products with stock above zero.
§2.3 A product record contains `id`, `name`, `priceCents`, `stock`, `seller`, `category` and `description`. `category` is the category id; `seller` is `null` for the shop's own products.

### §3 Cart

§3.1 The cart is server-side per customer: `GET /cart` returns it; `POST /cart/items` takes `{ productId, qty }`, adds a product and quantities add up per product; `DELETE /cart/items/<productId>` removes the line, and removing a product that is not in the cart is not an error. Each of these calls answers `{ cart }` with `lines`, `campaign`, `subtotalCents`, `discountCents`, `taxCents` and `totalCents`. A line has `productId`, `qty`, `unitPriceCents` (the current product price) and `lineCents`.
§3.2 Adding more than 99 units of one product returns HTTP 400 with `quantity_limit`; adding more units than the stock holds returns HTTP 409 with `insufficient_stock`. Both count the units already in the cart, and the unit limit is checked first. A `qty` that is not a whole number above zero returns HTTP 400 with `invalid_quantity`; an unknown product returns HTTP 404 with `not_found`.

### §4 Campaigns

§4.1 `POST /cart/campaign` takes `{ code }`, applies a campaign code to the cart and answers `{ cart }`; another valid code replaces the first.
§4.2 An unknown campaign code returns HTTP 404 with `campaign_unknown`; an expired one returns HTTP 400 with `campaign_expired`. A refused code leaves the cart as it was.

### §5 Checkout

§5.1 `POST /checkout` takes `{ paymentMethod }` (the only value is `card`) and answers 200 `{ order }`, also when the payment is not approved; an empty cart returns HTTP 400 with `cart_empty`, and a missing or other `paymentMethod` returns HTTP 400 with `bad_request`. When the stock no longer covers a line, it returns HTTP 409 with `insufficient_stock` before any payment: no order is created and the cart is kept.
§5.2 An order is `pending` only while its payment request is running. An approved payment sets the order to `paid`, lowers the stock by each line quantity, empties the cart and removes its campaign code. Declined, unanswered, unreachable and extra-confirmation cases leave the stock and the cart alone (order statuses `payment_declined`, `payment_timeout`, `requires_action`). The backend waits 3 seconds for the payment provider by default; no answer in that time, or no connection, gives `payment_timeout`. Without an answer, the checkout itself answers in less than 4 seconds.
§5.3 The order object is `{ id, status, totalCents, paidCents, lines }` and `id` has the form `o-<number>`; a line has the same fields as a cart line (§3.1). §8.1 adds the shipment fields.
§5.4 Only for setting up a test environment, not a product feature: `POST /admin/config` sets the URLs of the payment provider, the sellers feed and the shipping carrier, and the payment and shipping client timeouts, at runtime; `GET /admin/config` returns them.
§5.5 While a customer has a `payment_timeout` order without a known result, `POST /checkout` first asks the payment provider for that result, before it looks at the cart. An invalid `paymentMethod` is still refused first. The backend waits at most 0.5 seconds for that result. While the result is unknown, also when the provider does not answer in that time or cannot be reached, it returns HTTP 409 with `payment_result_unknown`: no order is created, nothing is charged and the cart is kept. If the payment was approved, the call starts no new payment and answers 200 with the earlier order, now `paid`. If it was not approved, or the provider never received it, the earlier order stays `payment_timeout` and the checkout continues as usual. A webhook (§6.2) that reports the approval also makes the result known. When it arrives while the payment request is still running, a missing answer does not give `payment_timeout`: the order is `paid`, as after an approved payment (§5.2).
§5.6 When a `payment_timeout` order without a known result turns out to be approved, this happens once, whether the checkout or the webhook learns it first: the order becomes `paid`; its quantities are taken off the cart lines of the same products, so units and products added later stay; and its campaign code is removed if it is still the cart's code. If the stock covers every line of the order, the stock is lowered by each line quantity and the carrier is asked for a shipment. If at least one line is not covered, no stock changes, no shipment is requested and `shipmentError` is `insufficient_stock`.

### §6 Orders and payment webhooks

§6.1 `GET /orders/<id>` returns the order; an unknown id or another customer's order returns HTTP 404 with `not_found`.
§6.2 `POST /webhooks/payment` takes `{ eventId, orderId, amountCents }`: the first time an event id is seen it adds `amountCents` to the order's `paidCents` and sets the order `paid`; a repeated event id is ignored (still 200). It changes only `paidCents` and the status, never the stock, the cart or the shipment, except for a late approval (§5.6). An unknown order returns HTTP 404 with `not_found`, and a missing or invalid field returns HTTP 400 with `bad_request`.
§6.3 `paidCents` counts only money confirmed by payment webhooks; the checkout answer itself never adds to it. A webhook that arrives before the checkout answers is already counted in that answer, so its `paidCents` is 0 only when the webhook comes later.

### §7 Seller feeds and the catalog sync

§7.1 Third-party seller feeds are imported into the catalog by the admin sync, `POST /admin/sync`, which answers with the counts `imported`, `updated` and `skipped`; a later sync updates a product it imported before. An imported product carries its seller's name in `seller`, and products of the shop itself carry none (`null`).
§7.2 A feed older than 24 hours is refused with HTTP 409 `feed_stale`; an unreachable or failing sellers service gives HTTP 502 `sellers_unavailable`.
§7.3 A record is skipped when its name is missing, its price is not a non-negative whole number of cents, its stock is not a non-negative whole number, its currency is not USD, its category is unknown, or its SKU repeats within the same seller's feed; the first record wins.
§7.4 The seller's description is kept and returned in the product's `description` field as plain text, exactly as delivered; it is never cleaned or shortened.

### §8 Shipments and tracking

§8.1 After a checkout with an approved payment, and after a late approval that the stock covers (§5.6), the backend asks the shipping carrier for a shipment; the order object carries `shipment` (`{ trackingCode, status }` or `null`) and `shipmentError` (`null` unless creating the shipment failed or the stock did not cover a late approval). `status` is `created`, `in_transit`, `delivered` or `lost`.
§8.2 `GET /orders/<id>` asks the carrier for the current status. The tracking status shown only moves forward: a backwards status from the carrier is ignored; `delivered` and `lost` are final. If the carrier cannot be reached, the stored status is shown.
§8.3 An order that was not paid never gets a shipment: `shipment` and `shipmentError` are `null`.
§8.4 A carrier error (rejected address, timeout, outage, unreachable) never fails a checkout: the order stays `paid` and the error is recorded in `shipmentError`: `address_rejected`, `shipping_timeout`, or `shipping_unavailable` for an outage or an unreachable carrier.
§8.5 Orders over 75 USD ship free; below that a flat 5 USD shipping fee is added at checkout.
§8.6 A delivered order can be returned within 14 days of delivery; a refund goes back to the original payment method.
