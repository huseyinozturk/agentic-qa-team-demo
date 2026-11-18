// Home: search (debounced 300 ms), category and price filters, paged product list.
import { useEffect, useState } from 'react';
import type { Api, Product, ProductPage } from '../api.ts';
import { formatCents, pageCount } from '../format.ts';

const PAGE_SIZE = 10;

export default function Home({ api }: { api: Api }) {
  const [categories, setCategories] = useState<{ id: string; name: string }[]>([]);
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [inStockOnly, setInStockOnly] = useState(false);
  const [min, setMin] = useState('');
  const [max, setMax] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<ProductPage | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    api.categories().then(setCategories).catch(() => setCategories([]));
  }, [api]);

  // search runs after 300 ms of no typing
  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(typed);
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [typed]);

  useEffect(() => {
    let live = true;
    setFailed(false);
    const wholeUnitsToCents = (v: string): number | undefined => (v === '' ? undefined : Math.round(Number(v) * 100));
    api
      .listProducts({
        category: category === '' ? undefined : category,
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
      <select data-testid="category-select" value={category} onChange={(e) => { setCategory(e.target.value); setPage(1); }}>
        <option value="">All categories</option>
        {categories.map((c) => (
          <option key={c.id} value={c.id}>{c.name}</option>
        ))}
      </select>
      <label>
        <input data-testid="in-stock-checkbox" type="checkbox" checked={inStockOnly} onChange={(e) => { setInStockOnly(e.target.checked); setPage(1); }} />
        In stock only
      </label>
      <input data-testid="min-price-input" type="number" min={0} value={min} placeholder="min" onChange={(e) => { setMin(e.target.value); setPage(1); }} />
      <input data-testid="max-price-input" type="number" min={0} value={max} placeholder="max" onChange={(e) => { setMax(e.target.value); setPage(1); }} />

      {failed && <p data-testid="list-error-text" className="error-text">Could not load products</p>}

      <div data-testid="product-list">
        {(data?.items ?? []).map((p: Product) => (
          <a data-testid={`product-card-${p.id}`} key={p.id} className="product-card" href={`#/product/${p.id}`}>
            <strong>{p.name}</strong>
            <span>{formatCents(p.priceCents)}</span>
            <span>{p.stock > 0 ? 'In stock' : 'Out of stock'}</span>
          </a>
        ))}
      </div>

      <button data-testid="page-prev-button" type="button" onClick={() => setPage((n) => Math.max(1, n - 1))} disabled={data === null || page <= 1}>Previous</button>
      <span data-testid="page-indicator-text">Page {page} of {lastPage}</span>
      <button data-testid="page-next-button" type="button" onClick={() => setPage((n) => n + 1)} disabled={data === null || page >= lastPage}>Next</button>
    </section>
  );
}
