// Home: search (debounced 300 ms), category chips, price filters, paged product list.
// The filter state lives in App and survives navigation.
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View, Switch } from 'react-native';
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
  onProduct,
}: {
  api: Api;
  flags: Record<string, boolean>; // loaded once at start; no flag is used yet
  filters: HomeFilters;
  setFilters: React.Dispatch<React.SetStateAction<HomeFilters>>;
  onProduct: (id: string) => void;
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
    if (isFlagOn(flags, 'MOB-search-ignores-category') && search !== '') {
      // SEEDED BUG MOB-search-ignores-category: when ON a search text makes the request run over all categories, ignoring the chosen chip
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
  }, [api, search, category, inStockOnly, min, max, page, flags]);

  const lastPage = data ? pageCount(data.total, data.pageSize) : 1;

  return (
    <View style={styles.screen}>
      <Text style={styles.h1}>Products</Text>
      <TextInput testID="search-input" autoCorrect={false} autoCapitalize="none" spellCheck={false} style={styles.input} value={typed} placeholder="Search products" onChangeText={setTyped} />
      <View style={styles.row}>
        <TouchableOpacity testID="category-chip-all" style={styles.chip} onPress={() => setFilters((f) => ({ ...f, category: '', page: 1 }))}>
          <Text style={category === '' ? styles.chipOn : styles.chipOff}>All categories</Text>
        </TouchableOpacity>
        {categories.map((c) => (
          <TouchableOpacity testID={`category-chip-${c.id}`} style={styles.chip} key={c.id} onPress={() => setFilters((f) => ({ ...f, category: c.id, page: 1 }))}>
            <Text style={category === c.id ? styles.chipOn : styles.chipOff}>{c.name}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <View style={styles.row}>
        <Switch testID="in-stock-switch" value={inStockOnly} onValueChange={(v) => setFilters((f) => ({ ...f, inStockOnly: v, page: 1 }))} />
        <Text>In stock only</Text>
      </View>
      <View style={styles.row}>
        <TextInput testID="min-price-input" style={styles.inputSmall} value={min} placeholder="min" keyboardType="number-pad" onChangeText={(v) => setFilters((f) => ({ ...f, min: v, page: 1 }))} />
        <TextInput testID="max-price-input" style={styles.inputSmall} value={max} placeholder="max" keyboardType="number-pad" onChangeText={(v) => setFilters((f) => ({ ...f, max: v, page: 1 }))} />
      </View>

      {failed ? <Text testID="list-error-text" style={styles.error}>Could not load products</Text> : null}
      {!failed && data !== null && data.items.length === 0 ? <Text testID="list-empty-text">No products found</Text> : null}

      <View style={styles.row}>
        <TouchableOpacity testID="page-prev-button" style={styles.button} onPress={() => setFilters((f) => ({ ...f, page: Math.max(1, f.page - 1) }))} disabled={data === null || page <= 1}>
          <Text style={styles.buttonText}>Previous</Text>
        </TouchableOpacity>
        <Text testID="page-indicator-text">Page {page} of {lastPage}</Text>
        <TouchableOpacity testID="page-next-button" style={styles.button} onPress={() => setFilters((f) => ({ ...f, page: f.page + 1 }))} disabled={data === null || page >= lastPage}>
          <Text style={styles.buttonText}>Next</Text>
        </TouchableOpacity>
      </View>

      <View testID="product-list">
        {(data?.items ?? []).map((p: Product) => (
          <TouchableOpacity testID={`product-card-${p.id}`} style={styles.card} key={p.id} onPress={() => onProduct(p.id)}>
            <Text style={styles.cardName}>{p.name}</Text>
            <Text>{formatCents(p.priceCents)}</Text>
            <Text>{p.stock > 0 ? 'In stock' : 'Out of stock'}</Text>
          </TouchableOpacity>
        ))}
      </View>

    </View>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 16, gap: 8 },
  h1: { fontSize: 24, fontWeight: 'bold', marginVertical: 8 },
  input: { borderWidth: 1, borderColor: '#999', borderRadius: 4, padding: 8, minWidth: 200 },
  inputSmall: { borderWidth: 1, borderColor: '#999', borderRadius: 4, padding: 8, width: 80 },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  chip: { borderWidth: 1, borderColor: '#999', borderRadius: 12, padding: 6 },
  chipOn: { fontWeight: 'bold' },
  chipOff: {},
  card: { borderWidth: 1, borderColor: '#ddd', borderRadius: 4, padding: 10, marginVertical: 4, gap: 2 },
  cardName: { fontWeight: 'bold' },
  button: { backgroundColor: '#123', borderRadius: 4, padding: 10 },
  buttonText: { color: '#fff' },
  error: { color: '#a00' },
});
