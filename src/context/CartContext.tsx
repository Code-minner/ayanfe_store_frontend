"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  shippingFeeFor,
  type ShippingMethodId,
} from "@/data/shipping";
import {
  cartSubtotalWithBonus,
  productQtyInCart,
  roundMoney,
  unitPriceWithBonus,
} from "@/lib/quantityBonus";

export interface CartItem {
  id: string;
  productId: string;
  variantId?: string;
  variantLabel?: string;
  name: string;
  image: string;
  /** List / catalog unit price (before quantity bonus). */
  price: number;
  quantity: number;
  /** Max packs / units available for this line when added */
  maxStock?: number;
  color?: string;
  /** Pack / size label (e.g. 36, 5 pieces) */
  size?: string;
  brand?: string;
  href?: string;
  /** Buy this many of the product (all lines) to unlock bonusPercent. */
  bonusQty?: number;
  bonusPercent?: number;
}

interface CartContextValue {
  items: CartItem[];
  itemCount: number;
  /** Subtotal after quantity bonuses. */
  subtotal: number;
  /** Subtotal if no quantity bonuses applied. */
  listSubtotal: number;
  bonusSavings: number;
  fee: number;
  shippingMethod: ShippingMethodId;
  shippingFee: number;
  total: number;
  setShippingMethod: (method: ShippingMethodId) => void;
  addItem: (
    item: Omit<CartItem, "quantity" | "id"> & { id?: string },
    quantity?: number
  ) => { addedQty: number; lineQty: number; atLimit: boolean };
  setQuantity: (id: string, quantity: number) => void;
  increment: (id: string) => void;
  decrement: (id: string) => void;
  removeItem: (id: string) => void;
  clearCart: () => void;
  /**
   * Apply live stock from checkout validate:
   * available 0 -> remove line; else cap qty + maxStock.
   */
  reconcileStock: (
    issues: {
      productId?: string;
      variantId?: string;
      size?: string;
      color?: string;
      available: number;
    }[]
  ) => { removed: number; reduced: number };
  /** Total units of a product across sizes/colors. */
  productQuantity: (productId: string) => number;
  /** Units already in cart for one size/color choice. */
  choiceQuantity: (opts: {
    productId: string;
    variantId?: string;
    color?: string;
  }) => number;
  /** Effective unit price for a line after bonus. */
  effectiveUnitPrice: (item: CartItem) => number;
}

const CartContext = createContext<CartContextValue | null>(null);
const STORAGE_KEY = "ayanfe-cart";
const SHIPPING_KEY = "ayanfe-shipping-method";

function lineId(item: {
  productId: string;
  variantId?: string;
  color?: string;
}) {
  return [item.productId, item.variantId, item.color].filter(Boolean).join("-");
}

function normalizeStoredItem(raw: Partial<CartItem> & { id?: string }): CartItem | null {
  if (!raw || typeof raw !== "object") return null;
  const productId =
    typeof raw.productId === "string" && raw.productId
      ? raw.productId
      : typeof raw.id === "string"
        ? raw.id.split("-")[0] || raw.id
        : "";
  if (!productId || typeof raw.name !== "string" || typeof raw.image !== "string") {
    return null;
  }
  const price = Number(raw.price);
  const quantity = Math.max(1, Math.floor(Number(raw.quantity) || 1));
  if (!Number.isFinite(price) || price < 0) return null;

  const variantId = typeof raw.variantId === "string" ? raw.variantId : undefined;
  const color = typeof raw.color === "string" ? raw.color : undefined;
  const maxStock =
    typeof raw.maxStock === "number" && Number.isFinite(raw.maxStock)
      ? Math.max(0, Math.floor(raw.maxStock))
      : undefined;

  const size =
    typeof raw.size === "string"
      ? raw.size
      : typeof raw.variantLabel === "string"
        ? raw.variantLabel
        : undefined;
  const brand = typeof raw.brand === "string" ? raw.brand : undefined;
  const bonusQty =
    typeof raw.bonusQty === "number" && Number.isFinite(raw.bonusQty) && raw.bonusQty >= 1
      ? Math.floor(raw.bonusQty)
      : undefined;
  const bonusPercent =
    typeof raw.bonusPercent === "number" &&
    Number.isFinite(raw.bonusPercent) &&
    raw.bonusPercent > 0 &&
    raw.bonusPercent <= 100
      ? raw.bonusPercent
      : undefined;

  return {
    id: raw.id || lineId({ productId, variantId, color }),
    productId,
    variantId,
    variantLabel: typeof raw.variantLabel === "string" ? raw.variantLabel : size,
    name: raw.name,
    image: raw.image,
    price,
    quantity: maxStock !== undefined ? Math.min(quantity, Math.max(1, maxStock)) : quantity,
    maxStock,
    color,
    size,
    brand,
    href: typeof raw.href === "string" ? raw.href : undefined,
    bonusQty,
    bonusPercent,
  };
}

export function CartProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<CartItem[]>([]);
  const [shippingMethod, setShippingMethodState] =
    useState<ShippingMethodId>("local_pickup");
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown[];
        if (Array.isArray(parsed)) {
          setItems(
            parsed
              .map((row) => normalizeStoredItem(row as Partial<CartItem>))
              .filter((row): row is CartItem => Boolean(row))
          );
        }
      }
      const ship = localStorage.getItem(SHIPPING_KEY) as ShippingMethodId | null;
      if (ship === "local_pickup" || ship === "waybill" || ship === "stockpile") {
        setShippingMethodState(ship);
      }
    } catch {
      /* ignore corrupt storage */
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  }, [items, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    localStorage.setItem(SHIPPING_KEY, shippingMethod);
  }, [shippingMethod, hydrated]);

  const setShippingMethod = (method: ShippingMethodId) => {
    setShippingMethodState(method);
  };

  const addItem = (
    item: Omit<CartItem, "quantity" | "id"> & { id?: string },
    quantity = 1
  ): { addedQty: number; lineQty: number; atLimit: boolean } => {
    const id = item.id || lineId(item);
    const cap = item.maxStock;
    const addQty = Math.max(1, Math.floor(quantity));
    let result = { addedQty: 0, lineQty: 0, atLimit: false };

    setItems((prev) => {
      const existing = prev.find((p) => p.id === id);
      if (existing) {
        const nextQty = existing.quantity + addQty;
        const limited =
          cap !== undefined ? Math.min(nextQty, Math.max(0, cap)) : nextQty;
        const addedQty = Math.max(0, limited - existing.quantity);
        result = {
          addedQty,
          lineQty: limited,
          atLimit: cap !== undefined ? limited >= cap : false,
        };
        if (limited <= 0) return prev.filter((p) => p.id !== id);
        return prev.map((p) =>
          p.id === id
            ? {
                ...p,
                quantity: limited,
                maxStock: cap ?? p.maxStock,
                price: item.price,
                variantLabel: item.variantLabel ?? p.variantLabel,
                size: item.size ?? item.variantLabel ?? p.size,
                brand: item.brand ?? p.brand,
                color: item.color ?? p.color,
                bonusQty: item.bonusQty ?? p.bonusQty,
                bonusPercent: item.bonusPercent ?? p.bonusPercent,
              }
            : p
        );
      }
      const startQty = cap !== undefined ? Math.min(addQty, Math.max(0, cap)) : addQty;
      result = {
        addedQty: startQty,
        lineQty: startQty,
        atLimit: cap !== undefined ? startQty >= cap : false,
      };
      if (startQty <= 0) return prev;
      return [
        ...prev,
        {
          ...item,
          id,
          quantity: startQty,
        },
      ];
    });

    return result;
  };

  const setQuantity = (id: string, quantity: number) => {
    setItems((prev) =>
      prev
        .map((p) => {
          if (p.id !== id) return p;
          const next = Math.max(1, Math.floor(quantity));
          const limited =
            p.maxStock !== undefined ? Math.min(next, Math.max(1, p.maxStock)) : next;
          return { ...p, quantity: limited };
        })
        .filter((p) => p.quantity > 0)
    );
  };

  const increment = (id: string) => {
    setItems((prev) =>
      prev.map((p) => {
        if (p.id !== id) return p;
        const next = p.quantity + 1;
        if (p.maxStock !== undefined && next > p.maxStock) return p;
        return { ...p, quantity: next };
      })
    );
  };

  const decrement = (id: string) => {
    setItems((prev) =>
      prev
        .map((p) => (p.id === id ? { ...p, quantity: p.quantity - 1 } : p))
        .filter((p) => p.quantity > 0)
    );
  };

  const removeItem = (id: string) => {
    setItems((prev) => prev.filter((p) => p.id !== id));
  };

  const clearCart = () => setItems([]);

  const reconcileStock = (
    issues: {
      productId?: string;
      variantId?: string;
      size?: string;
      color?: string;
      available: number;
    }[]
  ) => {
    let removed = 0;
    let reduced = 0;
    if (!issues.length) return { removed, reduced };

    const norm = (s?: string) => (s || "").trim().toLowerCase();
    const matches = (
      item: CartItem,
      issue: {
        productId?: string;
        variantId?: string;
        size?: string;
        color?: string;
      }
    ) => {
      if (issue.productId && item.productId !== issue.productId) return false;
      if (issue.variantId && item.variantId && item.variantId !== issue.variantId) {
        // Still allow size match when variant ids drifted after merges.
        const itemSize = norm(item.size || item.variantLabel);
        const issueSize = norm(issue.size);
        if (!issueSize || itemSize !== issueSize) return false;
      } else if (issue.size) {
        const itemSize = norm(item.size || item.variantLabel);
        if (itemSize && itemSize !== norm(issue.size)) return false;
      }
      if (norm(issue.color) && norm(item.color) !== norm(issue.color)) return false;
      return true;
    };

    setItems((prev) => {
      let next = [...prev];
      for (const issue of issues) {
        const available = Math.max(0, Math.floor(issue.available || 0));
        next = next.flatMap((item) => {
          if (!matches(item, issue)) return [item];
          if (available <= 0) {
            removed += 1;
            return [];
          }
          if (item.quantity > available) {
            reduced += 1;
            return [{ ...item, quantity: available, maxStock: available }];
          }
          return [{ ...item, maxStock: available }];
        });
      }
      return next;
    });

    return { removed, reduced };
  };

  const value = useMemo(() => {
    const listSubtotal = roundMoney(
      items.reduce((sum, i) => sum + i.price * i.quantity, 0)
    );
    const subtotal = cartSubtotalWithBonus(items);
    const bonusSavings = roundMoney(Math.max(0, listSubtotal - subtotal));
    const shippingFee = items.length > 0 ? shippingFeeFor(shippingMethod) : 0;
    return {
      items,
      itemCount: items.reduce((sum, i) => sum + i.quantity, 0),
      subtotal,
      listSubtotal,
      bonusSavings,
      fee: 0,
      shippingMethod,
      shippingFee,
      total: roundMoney(subtotal + shippingFee),
      setShippingMethod,
      addItem,
      setQuantity,
      increment,
      decrement,
      removeItem,
      clearCart,
      reconcileStock,
      productQuantity: (productId: string) => productQtyInCart(items, productId),
      choiceQuantity: (opts: {
        productId: string;
        variantId?: string;
        color?: string;
      }) => {
        const id = lineId(opts);
        const hit = items.find((p) => p.id === id);
        return hit?.quantity ?? 0;
      },
      effectiveUnitPrice: (item: CartItem) =>
        unitPriceWithBonus(
          item.price,
          item.bonusQty,
          item.bonusPercent,
          productQtyInCart(items, item.productId)
        ),
    };
  }, [items, shippingMethod]);

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart() {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error("useCart must be used within CartProvider");
  return ctx;
}
