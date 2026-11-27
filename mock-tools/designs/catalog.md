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
D6 Example data for tests: the list shows 10 products a page, ordered by product id. After a reset the shop has 32 products of its own: Outdoor 7, Garden 7, Electronics 6, Kitchen 6, Books 6. Two are out of stock, both in Garden: Herb Scissors (`p-1016`) and Garden Hose (`p-1020`). When the seller feed is synced, 6 imported products are added (Outdoor 3, Garden 1, Kitchen 1, Books 1), 38 in all. No category fills more than one page; a result with a second page is, for example, all categories (4 pages) or all categories in stock only (30 of the shop's own products, 3 pages; 36 and 4 pages with the imported ones).
