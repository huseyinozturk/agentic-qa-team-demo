// The API client for the TokenMart backend. Plain TypeScript: no React, no
// Vite-specific config access, no browser storage or DOM calls - it also runs
// in Node, and all configuration is passed in as arguments.
export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(`ApiError ${status}: ${code}`);
    this.status = status;
    this.code = code;
  }
}

export type Product = {
  id: string;
  name: string;
  category: string;
  priceCents: number;
  stock: number;
  description: string;
  seller: string | null;
};
export type CartLine = { productId: string; qty: number; unitPriceCents: number; lineCents: number };
export type Cart = {
  lines: CartLine[];
  campaign: string | null;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
};
export type Order = {
  id: string;
  status: string;
  totalCents: number;
  paidCents: number;
  lines: CartLine[];
  shipment: { trackingCode: string; status: string } | null;
  shipmentError: string | null;
};

export type ListProductsParams = {
  category?: string;
  q?: string;
  inStockOnly?: boolean;
  minPriceCents?: number;
  maxPriceCents?: number;
  page?: number;
  pageSize?: number;
};
export type ProductPage = { items: Product[]; total: number; page: number; pageSize: number };

// The backend answers { cart } or { order } wrappers: unwrap them.
export function createApi(baseUrl: string) {
  let token: string | null = null;

  const request = async (method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
    const res = await fetch(baseUrl + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data: Record<string, unknown> = {};
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      // empty body
    }
    if (!res.ok) throw new ApiError(res.status, typeof data.error === 'string' ? data.error : 'unknown_error');
    return data;
  };

  const listProducts = async (p: ListProductsParams = {}): Promise<ProductPage> => {
    const params = new URLSearchParams();
    if (p.category) params.set('category', p.category);
    if (p.q) params.set('q', p.q);
    if (p.inStockOnly) params.set('inStockOnly', 'true');
    if (p.minPriceCents !== undefined) params.set('minPriceCents', String(p.minPriceCents));
    if (p.maxPriceCents !== undefined) params.set('maxPriceCents', String(p.maxPriceCents));
    if (p.page !== undefined) params.set('page', String(p.page));
    if (p.pageSize !== undefined) params.set('pageSize', String(p.pageSize));
    const qs = params.toString() !== '' ? `?${params.toString()}` : '';
    return (await request('GET', `/products${qs}`)) as ProductPage;
  };

  return {
    getToken: () => token,
    setToken: (t: string | null) => {
      token = t;
    },
    categories: async (): Promise<{ id: string; name: string }[]> => {
      const r = await request('GET', '/categories');
      return (r.items ?? []) as { id: string; name: string }[];
    },
    listProducts,
    getProduct: async (id: string): Promise<Product> => (await request('GET', `/products/${encodeURIComponent(id)}`)) as Product,
    requestCode: async (email: string): Promise<void> => {
      await request('POST', '/otp/request', { email });
    },
    // returns the token AND stores it with setToken
    verifyCode: async (email: string, code: string): Promise<string> => {
      const r = await request('POST', '/otp/verify', { email, code });
      const t = typeof r.token === 'string' ? r.token : '';
      token = t;
      return t;
    },
    getCart: async (): Promise<Cart> => ((await request('GET', '/cart')).cart ?? {}) as Cart,
    addToCart: async (productId: string, qty: number): Promise<Cart> =>
      ((await request('POST', '/cart/items', { productId, qty })).cart ?? {}) as Cart,
    removeFromCart: async (productId: string): Promise<Cart> =>
      ((await request('DELETE', `/cart/items/${encodeURIComponent(productId)}`)).cart ?? {}) as Cart,
    applyCampaign: async (code: string): Promise<Cart> =>
      ((await request('POST', '/cart/campaign', { code })).cart ?? {}) as Cart,
    checkout: async (paymentMethod: string): Promise<Order> =>
      ((await request('POST', '/checkout', { paymentMethod })).order ?? {}) as Order,
    getOrder: async (id: string): Promise<Order> => (await request('GET', `/orders/${encodeURIComponent(id)}`)) as Order,
    getFlags: async (): Promise<Record<string, boolean>> => ((await request('GET', '/flags')).flags ?? {}) as Record<string, boolean>,
  };
}

export type Api = ReturnType<typeof createApi>;
