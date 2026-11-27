# Design: Catalog
Screen id: catalog
Owner: Design (a fake role). Fourth in the source hierarchy, after PRD, API spec and design notes.

## Elements
- `search-input`: the search field at the top
- `category-select`: the category filter, a drop-down with "All categories" first
- `in-stock-checkbox`: the in-stock-only filter
- `min-price-input`: the lowest price, in USD
- `max-price-input`: the highest price, in USD
- `product-list`: the list of product cards
- `product-card-${id}`: one card per product, showing name, price and stock state
- `page-prev-button`: previous results page
- `page-next-button`: next results page
- `page-indicator-text`: "Page N of M"
- `list-empty-text`: shown when a search or filter matches nothing

## Behaviour
D1 Product cards show the name, the price and "In stock" or "Out of stock".
D2 A search or filter that matches nothing shows "No products found" in `list-empty-text`.
D3 The page indicator shows the current page and the page count, e.g. "Page 1 of 4".
D4 All filters are on the screen at once, next to the search field; there is no filter panel. The price fields include both ends.
D5 Opening a product and coming back keeps the search text, the category, the in-stock filter, the price fields and the page.
D6 Example data for tests: the list shows 10 products a page, ordered by product id. Every test starts with the seller feed synced: the shop's 32 products (Outdoor 7, Garden 7, Electronics 6, Kitchen 6, Books 6) plus 6 imported ones (Outdoor 3, Garden 1, Kitchen 1, Books 1), 38 in all: Outdoor 10, Garden 8, Electronics 6, Kitchen 7, Books 7. Two are out of stock, both in Garden: Herb Scissors (`p-1016`) and Garden Hose (`p-1020`). No category fills more than one page; all categories give 4 pages, and all categories in stock only 36 products, 4 pages. When the sellers service refuses the feed, only the shop's 32 products are there (in stock only: 30, 3 pages).
