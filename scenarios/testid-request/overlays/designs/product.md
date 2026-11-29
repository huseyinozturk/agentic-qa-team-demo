# Design: Product
Planted: missing-testids
Screen id: product
Owner: Design (a fake role). Fourth in the source hierarchy, after PRD, API spec and design notes.

## Elements
- `product-name-text`: the product name
- `product-price-text`: the price
- `product-stock-text`: the stock count
- `product-seller-text`: "Sold by <seller>"
- `product-description-text`: the product description
- `quantity-input`: the quantity to add
- `add-to-cart-button`: adds the quantity to the cart
- `add-to-cart-error-text`: the error line under the form, empty while there is no error
- `back-to-list-link`: back to the catalog

## Behaviour
D1 The detail page shows name, price, stock count and who sells the product.
D2 An invalid quantity (empty, below 1 or not whole) shows "Quantity must be at least 1" without sending a request. Adding more than 10 units of a product shows "At most 10 units per product", and adding more than the stock shows "Not enough stock", both in `add-to-cart-error-text`.
D3 A successful add goes to the cart. A signed-out user who adds a product goes to the sign-in screen instead.
D4 Example data for tests: Pocket Compass (product id `p-2001`) is imported from the Acme Outdoor feed, and its page says "Sold by Acme Outdoor" and "USD 12.50"; Trail Backpack (product id `p-1001`) is the shop's own product, and its page says "Sold by TokenMart".
D5 A product page opens directly at `#/product/<product id>`.
D6 `back-to-list-link` ("Back to products") goes back to the catalog with the search text, the filters and the page as they were.
D7 More example data: Desk Lamp (product id `p-1003`) is the shop's own product at "USD 10.00" and starts with 50 in stock after a reset.
D8 The detail page shows the product description under the price, as plain text (TM-243). Example data: the Desk Lamp (`p-1003`) page says "Articulated desk lamp with a warm light."
