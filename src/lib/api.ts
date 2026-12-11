import type { Product, ProductVariant } from "@/data/products";
import { optimizeImage } from "@/lib/format";

const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api").replace(
  /\/$/,
  ""
);

/** Server unreachable (sleeping, offline, timed out), as opposed to an API error. */
export class NetworkError extends Error {}

export function isLikelyNetworkFailure(err: unknown): boolean {
  if (err instanceof NetworkError) return true;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /failed to fetch|networkerror|load failed|fetch failed|aborted|timeout|network request failed/i.test(
    msg
  );
}

let warmStarted = false;

/**
 * Wake the API early (Render free plan sleeps when idle) so it is ready by
 * the time the shopper reaches cart / checkout. Once per page load.
 */
export function warmApi() {
  if (warmStarted || typeof window === "undefined") return;
  warmStarted = true;
  void fetch(`${API_URL}/health`, { cache: "no-store" }).catch(() => {});
}

/**
 * Keep retrying a call while the network/server is unreachable (e.g. a sleeping
 * server waking up), so shoppers see "Loading..." instead of an error.
 * Real API errors (sold out, invalid cart) are thrown straight away.
 */
export async function untilReachable<T>(fn: () => Promise<T>, maxWaitMs = 180000): Promise<T> {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (!isLikelyNetworkFailure(err) || Date.now() + 3000 > deadline) throw err;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

export function friendlyNetworkMessage(action = "reach the store server"): string {
  return `Could not ${action}. Please try again.`;
}

/**
 * Fetch with short retries for Render free-tier cold starts.
 * Avoids raw "Failed to fetch" / localhost:4000 confusion on checkout.
 */
async function fetchWithRetry(
  input: string,
  init?: RequestInit,
  opts?: { retries?: number; timeoutMs?: number }
): Promise<Response> {
  const retries = opts?.retries ?? 2;
  const timeoutMs = opts?.timeoutMs ?? 25000;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(input, { ...init, signal: ctrl.signal });
      clearTimeout(timer);
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
        continue;
      }
    }
  }

  if (isLikelyNetworkFailure(lastErr)) {
    throw new NetworkError(friendlyNetworkMessage("reach the store server"));
  }
  throw lastErr instanceof Error ? lastErr : new NetworkError(friendlyNetworkMessage());
}

export type PaymentConfig = {
  bank: {
    bankName: string;
    accountName: string;
    accountNumber: string;
  };
  checkoutFee: number;
  paystackPublicKey: string | null;
  payments: {
    paystack: boolean;
    bankTransfer: boolean;
  };
  storeName?: string;
};

export type AuthApiUser = {
  id: string;
  email: string;
  role: string;
  name: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  avatarUrl?: string | null;
};

export type ApiProductVariantColor = {
  color: string;
  stock: number;
};

export type ApiProductVariant = {
  id: string;
  label: string;
  price: number;
  stock: number;
  maxPerOrder?: number;
  colors?: Array<string | ApiProductVariantColor>;
};

export type ApiProduct = {
  id: string;
  slug: string;
  name: string;
  image: string;
  images?: string[];
  price: number;
  originalPrice?: number | null;
  discountPercent?: number | null;
  bonusQty?: number | null;
  bonusPercent?: number | null;
  categorySlug: string;
  category?: string | null;
  brand?: string | null;
  colors?: string[];
  variants?: ApiProductVariant[] | null;
  badge?: string | null;
  subtitle?: string | null;
  stock?: number;
  description?: string;
  href?: string;
  isFeatured?: boolean;
  isNewArrival?: boolean;
};

/** Normalize API variants (colors may be string or {color,stock}) into ProductVariant. */
function parseVariants(raw: ApiProduct["variants"]): ProductVariant[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (v): v is ApiProductVariant =>
        Boolean(v) &&
        typeof v === "object" &&
        typeof v.id === "string" &&
        typeof v.label === "string" &&
        typeof v.price === "number" &&
        typeof v.stock === "number"
    )
    .map((v) => {
      const colorEntries: NonNullable<ProductVariant["colors"]> = [];
      const seen = new Set<string>();
      let hasStructuredColorStock = false;
      if (Array.isArray(v.colors)) {
        for (const entry of v.colors) {
          if (typeof entry === "string") {
            const color = entry.trim();
            if (!color) continue;
            const key = color.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            colorEntries.push({ color, stock: 0 });
          } else if (entry && typeof entry === "object") {
            const color = String(entry.color || "").trim();
            if (!color) continue;
            const key = color.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            hasStructuredColorStock = true;
            colorEntries.push({
              color,
              stock: Math.max(0, Math.floor(Number(entry.stock) || 0)),
            });
          }
        }
      }
      const stockFromColors = colorEntries.reduce((sum, c) => sum + c.stock, 0);
      const rawSizeStock = Math.max(0, Math.floor(v.stock));
      // Only replace size stock when colors actually carry inventory.
      // All-zero structured colors are legacy labels and must keep size stock,
      // otherwise cart allows add but checkout says not available.
      const usesColorInventory = hasStructuredColorStock && stockFromColors > 0;
      const stock = usesColorInventory ? stockFromColors : rawSizeStock;
      const out: ProductVariant = {
        id: v.id,
        label: v.label,
        price: v.price,
        stock,
      };
      if (typeof v.maxPerOrder === "number" && v.maxPerOrder > 0) {
        out.maxPerOrder = Math.floor(v.maxPerOrder);
      }
      if (usesColorInventory && colorEntries.length) out.colors = colorEntries;
      else if (!usesColorInventory && colorEntries.length) {
        // Keep color labels for the picker, but share size stock.
        out.colors = colorEntries.map((c) => ({ ...c, stock: 0 }));
      }
      return out;
    });
}

export function mapApiProduct(p: ApiProduct, opts?: { thumb?: boolean }): Product {
  const thumb = opts?.thumb !== false;
  const image = thumb ? optimizeImage(p.image, 480) : p.image;
  const images = (p.images?.length ? p.images : [p.image]).map((src) =>
    thumb ? optimizeImage(src, 720) : src
  );
  // Only use variants the admin saved. Do not invent options from subtitle text.
  const variants = parseVariants(p.variants);
  const prices = variants.length ? variants.map((v) => v.price) : [p.price];
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    image,
    images,
    price: p.price,
    priceMin: Math.min(...prices),
    priceMax: Math.max(...prices),
    originalPrice: p.originalPrice ?? undefined,
    discountPercent: p.discountPercent ?? undefined,
    bonusQty: p.bonusQty ?? undefined,
    bonusPercent: p.bonusPercent ?? undefined,
    categorySlug: p.categorySlug,
    category: p.category ?? undefined,
    brand: p.brand?.trim() || undefined,
    colors: p.colors ?? [],
    variants,
    badge: p.badge ?? undefined,
    subtitle: p.subtitle ?? undefined,
    stock: p.stock,
    description: p.description,
    href: p.href ?? `/product/${p.slug}`,
  };
}

export type ProductsPage = {
  products: Product[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
};

export async function apiFetchProductsPage(opts?: {
  category?: string;
  featured?: boolean;
  newer?: boolean;
  limit?: number;
  page?: number;
  q?: string;
}): Promise<ProductsPage> {
  const qs = new URLSearchParams();
  if (opts?.category) qs.set("category", opts.category);
  if (opts?.featured) qs.set("featured", "true");
  if (opts?.newer) qs.set("new", "true");
  if (opts?.q) qs.set("q", opts.q);
  qs.set("lean", "true");
  qs.set("page", String(opts?.page ?? 1));
  qs.set("limit", String(opts?.limit ?? 24));

  const res = await fetchWithRetry(
    `${API_URL}/products?${qs}`,
    {
      // Always hit the live API so landing/shop never stick on an empty build-time cache.
      cache: "no-store",
    },
    { retries: 2, timeoutMs: 20000 }
  );
  if (!res.ok) throw new Error("Could not load products");
  const data = (await res.json()) as {
    products: ApiProduct[];
    total?: number;
    page?: number;
    limit?: number;
    totalPages?: number;
  };
  const limit = data.limit ?? opts?.limit ?? 24;
  const total = data.total ?? data.products?.length ?? 0;
  return {
    products: (data.products ?? []).map((p) => mapApiProduct(p, { thumb: true })),
    total,
    page: data.page ?? opts?.page ?? 1,
    limit,
    totalPages: data.totalPages ?? Math.max(1, Math.ceil(total / limit)),
  };
}

export async function apiFetchProducts(opts?: {
  category?: string;
  featured?: boolean;
  newer?: boolean;
  limit?: number;
  page?: number;
}): Promise<Product[]> {
  const page = await apiFetchProductsPage(opts);
  return page.products;
}

export async function apiFetchProductBySlug(slug: string) {
  const res = await fetch(`${API_URL}/products/${encodeURIComponent(slug)}`, {
    next: { revalidate: 60 },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("Could not load product");
  const data = (await res.json()) as { product: ApiProduct };
  return mapApiProduct(data.product, { thumb: false });
}

function authHeaders(token?: string | null): HeadersInit {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function parseJson(res: Response) {
  return res.json().catch(() => ({}));
}

export async function fetchPaymentConfig(): Promise<PaymentConfig> {
  const res = await fetchWithRetry(
    `${API_URL}/checkout/payment-config`,
    { cache: "no-store" },
    { retries: 2, timeoutMs: 20000 }
  );
  if (!res.ok) throw new Error("Could not load payment settings");
  return res.json();
}

export async function apiLogin(email: string, password: string) {
  const res = await fetch(`${API_URL}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Invalid email or password");
  return data as { user: AuthApiUser; token: string };
}

export async function apiSendOtp(email: string, purpose: "signup" | "reset" = "signup") {
  const res = await fetch(`${API_URL}/auth/otp/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, purpose }),
  });
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Could not send verification code");
  return data as {
    message: string;
    email: string;
    expiresIn: number;
    delivered?: boolean;
    previewCode?: string;
  };
}

export async function apiRegister(input: {
  name?: string;
  firstName?: string;
  lastName?: string;
  email: string;
  password: string;
  phone?: string;
  otp: string;
}) {
  const res = await fetch(`${API_URL}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Could not create account");
  return data as { user: AuthApiUser; token: string };
}

export async function apiMe(token: string) {
  const res = await fetch(`${API_URL}/auth/me`, {
    headers: authHeaders(token),
    cache: "no-store",
  });
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Session expired");
  return data as { user: AuthApiUser };
}

export async function apiUpdateProfile(
  token: string,
  body: { firstName?: string; lastName?: string; email?: string; phone?: string }
) {
  const res = await fetch(`${API_URL}/auth/me`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders(token) },
    body: JSON.stringify(body),
  });
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Could not update profile");
  return data as { user: AuthApiUser };
}

export async function apiChangePassword(
  token: string,
  oldPassword: string,
  newPassword: string
) {
  const res = await fetch(`${API_URL}/auth/me/password`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authHeaders(token) },
    body: JSON.stringify({ oldPassword, newPassword }),
  });
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Could not update password");
  return data as { message: string };
}

export async function apiUploadAvatar(token: string, file: File) {
  const form = new FormData();
  form.append("avatar", file);
  const res = await fetch(`${API_URL}/auth/me/avatar`, {
    method: "POST",
    headers: authHeaders(token),
    body: form,
  });
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Could not upload avatar");
  return data as { user: AuthApiUser };
}

export async function apiGetWishlist(token: string) {
  const res = await fetch(`${API_URL}/wishlist`, {
    headers: authHeaders(token),
    cache: "no-store",
  });
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Could not load wishlist");
  return data as { items: ApiProduct[]; ids: string[]; slugs: string[] };
}

export async function apiAddWishlist(token: string, productSlugOrId: string) {
  // Prefer slug lookup — frontend catalog ids are often the slug, not the Neon cuid
  const looksLikeCuid = /^c[a-z0-9]{20,}$/i.test(productSlugOrId);
  const body = looksLikeCuid
    ? { productId: productSlugOrId }
    : { productSlug: productSlugOrId };
  const res = await fetch(`${API_URL}/wishlist`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(token) },
    body: JSON.stringify(body),
  });
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Could not add to wishlist");
  return data as { product: ApiProduct };
}

export async function apiRemoveWishlist(token: string, productSlugOrId: string) {
  const res = await fetch(`${API_URL}/wishlist/${encodeURIComponent(productSlugOrId)}`, {
    method: "DELETE",
    headers: authHeaders(token),
  });
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Could not remove from wishlist");
  return data as { removed: boolean };
}

type CheckoutItemInput = {
  productId: string;
  variantId?: string;
  name: string;
  image: string;
  price: number;
  quantity: number;
  color?: string;
  size?: string;
  brand?: string;
};

type CheckoutShippingInput = {
  method?: string;
  fullName?: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  email?: string;
  address?: string;
  city?: string;
  state?: string;
  country?: string;
};

function guestAuthHeaders(): HeadersInit {
  const token =
    typeof window !== "undefined" ? window.localStorage.getItem("ayanfe-token") : null;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export type CartStockIssue = {
  productId?: string;
  variantId?: string;
  size?: string;
  color?: string;
  name: string;
  message: string;
  available: number;
  requested: number;
};

function checkoutSessionHeaders(sessionId?: string): HeadersInit {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (sessionId) headers["X-Checkout-Session"] = sessionId;
  return headers;
}

/** Live stock check against the same rules checkout uses. */
export async function apiValidateCartStock(
  items: CheckoutItemInput[],
  sessionId?: string
) {
  try {
    const res = await fetchWithRetry(
      `${API_URL}/checkout/validate-stock`,
      {
        method: "POST",
        headers: checkoutSessionHeaders(sessionId),
        body: JSON.stringify({ items, sessionId }),
        cache: "no-store",
      },
      { retries: 2, timeoutMs: 25000 }
    );
    const data = await parseJson(res);
    if (res.status === 404) {
      // Older backend deploy without this route: do not hard-block checkout UI.
      return { ok: true, issues: [] as CartStockIssue[], message: null };
    }
    if (!res.ok) throw new Error(data.message || "Could not check stock");
    return data as {
      ok: boolean;
      issues: CartStockIssue[];
      message: string | null;
    };
  } catch (err) {
    if (isLikelyNetworkFailure(err)) {
      throw new NetworkError(friendlyNetworkMessage("check stock"));
    }
    throw err;
  }
}

export function cartItemsForStockCheck(
  items: {
    productId: string;
    variantId?: string;
    name: string;
    image: string;
    price: number;
    quantity: number;
    color?: string;
    size?: string;
    variantLabel?: string;
    brand?: string;
  }[]
): CheckoutItemInput[] {
  return items.map((i) => ({
    productId: i.productId,
    variantId: i.variantId,
    name: i.name,
    image: i.image,
    price: i.price,
    quantity: i.quantity,
    color: i.color,
    size: i.size || i.variantLabel,
    brand: i.brand,
  }));
}

/** Reserve cart stock for 5 minutes while the shopper completes payment. */
export async function apiHoldCheckoutStock(
  items: CheckoutItemInput[],
  sessionId: string
) {
  try {
    const res = await fetchWithRetry(
      `${API_URL}/checkout/hold`,
      {
        method: "POST",
        headers: checkoutSessionHeaders(sessionId),
        body: JSON.stringify({ items, sessionId }),
        cache: "no-store",
      },
      { retries: 2, timeoutMs: 25000 }
    );
    const data = await parseJson(res);
    if (!res.ok) throw new Error(data.message || "Could not reserve stock");
    return data as {
      ok: boolean;
      holdMinutes: number;
      expiresAt: string;
      message?: string;
    };
  } catch (err) {
    if (isLikelyNetworkFailure(err)) {
      throw new NetworkError(friendlyNetworkMessage("reserve your items"));
    }
    throw err;
  }
}

export async function submitBankTransferOrder(input: {
  email: string;
  items: CheckoutItemInput[];
  customerNote?: string;
  shipping?: CheckoutShippingInput;
  receipt: File;
}) {
  const form = new FormData();
  form.append("email", input.email);
  form.append("items", JSON.stringify(input.items));
  if (input.customerNote) form.append("customerNote", input.customerNote);
  if (input.shipping) form.append("shipping", JSON.stringify(input.shipping));
  form.append("receipt", input.receipt);

  try {
    const sessionId =
      typeof window !== "undefined"
        ? window.localStorage.getItem("ayanfe-checkout-session") || ""
        : "";
    const headers: HeadersInit = {
      ...guestAuthHeaders(),
      ...(sessionId ? { "X-Checkout-Session": sessionId } : {}),
    };
    if (sessionId) form.append("sessionId", sessionId);

    const res = await fetchWithRetry(
      `${API_URL}/checkout/bank-transfer`,
      {
        method: "POST",
        headers,
        body: form,
      },
      // Receipt uploads need a longer window + cold-start retries.
      { retries: 2, timeoutMs: 90000 }
    );

    const data = await parseJson(res);
    if (!res.ok) throw new Error(data.message || "Could not submit order");
    return data as {
      order: {
        id: string;
        _id?: string;
        invoiceNumber?: string;
        status: string;
        total: number;
        email: string;
      };
    };
  } catch (err) {
    if (isLikelyNetworkFailure(err)) {
      throw new NetworkError(friendlyNetworkMessage("upload your payment proof"));
    }
    throw err;
  }
}

export type CheckoutOrder = {
  id: string;
  _id?: string;
  invoiceNumber?: string | null;
  status: string;
  total: number;
  subtotal?: number;
  fee?: number;
  email: string;
  items?: {
    name: string;
    image: string;
    price: number;
    quantity: number;
  }[];
  paymentMethod?: string;
  createdAt?: string;
  shipping?: {
    method?: string;
    shippingFee?: number;
  } | null;
};

export async function createPaystackOrder(input: {
  email: string;
  items: CheckoutItemInput[];
  customerNote?: string;
  shipping?: CheckoutShippingInput;
}) {
  try {
    const sessionId =
      typeof window !== "undefined"
        ? window.localStorage.getItem("ayanfe-checkout-session") || ""
        : "";
    const res = await fetchWithRetry(
      `${API_URL}/checkout/paystack`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...guestAuthHeaders(),
          ...(sessionId ? { "X-Checkout-Session": sessionId } : {}),
        },
        body: JSON.stringify({ ...input, sessionId }),
      },
      { retries: 2, timeoutMs: 30000 }
    );
    const data = await parseJson(res);
    if (!res.ok) throw new Error(data.message || "Could not create order");
    return data as { order: CheckoutOrder };
  } catch (err) {
    if (isLikelyNetworkFailure(err)) {
      throw new NetworkError(friendlyNetworkMessage("start Paystack checkout"));
    }
    throw err;
  }
}

export async function initializePaystack(orderId: string, callbackUrl: string) {
  const res = await fetch(`${API_URL}/payments/paystack/initialize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...guestAuthHeaders(),
    },
    body: JSON.stringify({ orderId, callback_url: callbackUrl }),
  });
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Could not start Paystack payment");
  return data as {
    authorization_url: string;
    access_code: string;
    reference: string;
    orderId: string;
  };
}

export async function verifyPaystack(reference: string) {
  const res = await fetch(
    `${API_URL}/payments/paystack/verify/${encodeURIComponent(reference)}`,
    { cache: "no-store" }
  );
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Could not verify payment");
  return data as {
    order: CheckoutOrder;
    paystack: { status: string; reference: string };
  };
}

export type ApiOrder = {
  id: string;
  _id?: string;
  email: string;
  items: {
    name: string;
    image: string;
    price: number;
    quantity: number;
  }[];
  subtotal: number;
  fee: number;
  total: number;
  paymentMethod: string;
  status: string;
  invoiceNumber?: string | null;
  createdAt: string;
  shipping?: {
    method?: string;
    shippingFee?: number;
    fullName?: string;
    address?: string;
    city?: string;
    state?: string;
    phone?: string;
  } | null;
};

export async function apiFetchMyOrders(token: string) {
  const res = await fetch(`${API_URL}/orders/mine`, {
    headers: authHeaders(token),
    cache: "no-store",
  });
  const data = await parseJson(res);
  if (!res.ok) throw new Error(data.message || "Could not load orders");
  return data as { orders: ApiOrder[] };
}

/** Same invoice HTML document staff use in admin (for in-app preview). */
export async function apiFetchMyInvoice(token: string, orderId: string) {
  const res = await fetch(`${API_URL}/orders/${encodeURIComponent(orderId)}/invoice`, {
    headers: authHeaders(token),
    cache: "no-store",
  });
  const html = await res.text();
  if (!res.ok) {
    let message = "Could not open invoice";
    try {
      message = (JSON.parse(html) as { message?: string }).message || message;
    } catch {
      /* html error */
    }
    throw new Error(message);
  }
  return html;
}

export { API_URL };
