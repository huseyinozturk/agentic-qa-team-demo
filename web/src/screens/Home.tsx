// Home: search (debounced 300 ms), category and price filters, paged product list.
// The filter state lives in App.tsx and survives navigating to a product and back.
import { useEffect, useRef, useState } from 'react';
import type { Api, Product, ProductPage } from '../api.ts';
import { isFlagOn } from '../flags.ts';
import { formatCents, pageCount } from '../format.ts';

const PAGE_SIZE = 10;

export type HomeFilters = {
  search: string;
  category: string;
  inStockOnly: boolean;
  min: string;
  max: string;
  page: number;
};

export const EMPTY_FILTERS: HomeFilters = { search: '', category: '', inStockOnly: false, min: '', max: '', page: 1 };

export default function Home({
  api,
  flags,
  filters,
  setFilters,
}: {
  api: Api;
  flags: Record<string, boolean>;
  filters: HomeFilters;
  setFilters: React.Dispatch<React.SetStateAction<HomeFilters>>;
}) {
  const [categories, setCategories] = useState<{ id: string; name: string }[]>([]);
  const [typed, setTyped] = useState(filters.search);
  const [data, setData] = useState<ProductPage | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    api.categories().then(setCategories).catch(() => setCategories([]));
  }, [api]);

  // search runs after 300 ms of no typing; the page goes back to 1 only when
  // the search really changed, so a remount (back from a product) keeps the page
  useEffect(() => {
    const t = setTimeout(() => {
      setFilters((f) => (f.search === typed ? f : { ...f, search: typed, page: 1 }));
    }, 300);
    return () => clearTimeout(t);
  }, [typed, setFilters]);

  // leaving the list inside the 300 ms (opening a product right after typing)
  // still keeps what was typed: the pending search is committed on unmount, so
  // the search text survives the product visit (PRD §2.4)
  const typedRef = useRef(typed);
  typedRef.current = typed;
  useEffect(
    () => () => {
      const pending = typedRef.current;
      setFilters((f) => (f.search === pending ? f : { ...f, search: pending, page: 1 }));
    },
    [setFilters],
  );

  // the input follows the filter state when it changes elsewhere (e.g. a reset)
  useEffect(() => {
    setTyped(filters.search);
  }, [filters.search]);

  const { search, category, inStockOnly, min, max, page } = filters;

  useEffect(() => {
    let live = true;
    setFailed(false);
    const wholeUnitsToCents = (v: string): number | undefined => (v === '' ? undefined : Math.round(Number(v) * 100));
    // correct: the category is part of every request
    let requestCategory = category === '' ? undefined : category;
    if (isFlagOn(flags, 'WEB-search-ignores-category') && search !== '') {
      // SEEDED BUG WEB-search-ignores-category: when ON a search text makes the request run over all categories, ignoring the selected one
      requestCategory = undefined;
    }
    api
      .listProducts({
        category: requestCategory,
        q: search === '' ? undefined : search,
        inStockOnly: inStockOnly || undefined,
        minPriceCents: wholeUnitsToCents(min),
        maxPriceCents: wholeUnitsToCents(max),
        page,
        pageSize: PAGE_SIZE,
      })
      .then((d: ProductPage) => {
        if (live) setData(d);
      })
      .catch(() => {
        if (live) {
          setFailed(true);
          setData(null);
        }
      });
    return () => {
      live = false;
    };
  }, [api, search, category, inStockOnly, min, max, page]);

  const lastPage = data ? pageCount(data.total, data.pageSize) : 1;

  return (
    <section>
      <h1>Products</h1>
      <input data-testid="search-input" type="search" value={typed} placeholder="Search products" onChange={(e) => setTyped(e.target.value)} />
      <select data-testid="category-select" value={category} onChange={(e) => setFilters((f) => ({ ...f, category: e.target.value, page: 1 }))}>
        <option value="">All categories</option>
        {categories.map((c) => (
          <option key={c.id} value={c.id}>{c.name}</option>
        ))}
      </select>
      <label>
        <input data-testid="in-stock-checkbox" type="checkbox" checked={inStockOnly} onChange={(e) => setFilters((f) => ({ ...f, inStockOnly: e.target.checked, page: 1 }))} />
        In stock only
      </label>
      <input data-testid="min-price-input" type="number" min={0} value={min} placeholder="min" onChange={(e) => setFilters((f) => ({ ...f, min: e.target.value, page: 1 }))} />
      <input data-testid="max-price-input" type="number" min={0} value={max} placeholder="max" onChange={(e) => setFilters((f) => ({ ...f, max: e.target.value, page: 1 }))} />

      {failed && <p data-testid="list-error-text" className="error-text">Could not load products</p>}
      {!failed && data !== null && data.items.length === 0 && <p data-testid="list-empty-text">No products found</p>}

      <div data-testid="product-list">
        {(data?.items ?? []).map((p: Product) => (
          <a data-testid={`product-card-${p.id}`} key={p.id} className="product-card" href={`#/product/${p.id}`}>
            <strong>{p.name}</strong>
            <span>{formatCents(p.priceCents)}</span>
            <span>{p.stock > 0 ? 'In stock' : 'Out of stock'}</span>
          </a>
        ))}
      </div>

      <button data-testid="page-prev-button" type="button" onClick={() => setFilters((f) => ({ ...f, page: Math.max(1, f.page - 1) }))} disabled={data === null || page <= 1}>Previous</button>
      <span data-testid="page-indicator-text">Page {page} of {lastPage}</span>
      <button data-testid="page-next-button" type="button" onClick={() => setFilters((f) => ({ ...f, page: f.page + 1 }))} disabled={data === null || page >= lastPage}>Next</button>
    </section>
  );
}
