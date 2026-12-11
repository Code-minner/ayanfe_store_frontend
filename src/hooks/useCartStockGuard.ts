"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useCart } from "@/context/CartContext";
import {
  apiValidateCartStock,
  cartItemsForStockCheck,
  friendlyNetworkMessage,
  isLikelyNetworkFailure,
  untilReachable,
  type CartStockIssue,
} from "@/lib/api";
import { getCheckoutSessionId } from "@/lib/checkoutSession";

/**
 * Live stock guard for cart / checkout.
 * Removes or reduces OOS lines so customers never reach receipt upload with dead stock.
 */
export function useCartStockGuard(opts?: { auto?: boolean }) {
  const { items, reconcileStock } = useCart();
  const [checking, setChecking] = useState(false);
  const [stockError, setStockError] = useState("");
  const [issues, setIssues] = useState<CartStockIssue[]>([]);
  const ranForKey = useRef("");

  const validate = useCallback(async (opts?: { quietNetworkError?: boolean }) => {
    if (items.length === 0) {
      setIssues([]);
      setStockError("");
      return { ok: true as const, issues: [] as CartStockIssue[] };
    }

    setChecking(true);
    try {
      const check = () =>
        apiValidateCartStock(cartItemsForStockCheck(items), getCheckoutSessionId());
      // Shopper tapped checkout: keep loading and retry instead of erroring.
      const result = opts?.quietNetworkError ? await check() : await untilReachable(check);
      setIssues(result.issues || []);
      if (!result.ok && result.issues?.length) {
        reconcileStock(result.issues);
        const soldOut = result.issues.filter((i) => i.available <= 0).length;
        const reduced = result.issues.filter((i) => i.available > 0).length;
        const parts: string[] = [];
        if (soldOut > 0) {
          parts.push(
            `${soldOut} item${soldOut === 1 ? "" : "s"} ${soldOut === 1 ? "is" : "are"} out of stock and ${soldOut === 1 ? "was" : "were"} removed from your cart`
          );
        }
        if (reduced > 0) {
          parts.push(
            `${reduced} item${reduced === 1 ? "" : "s"} ${reduced === 1 ? "was" : "were"} reduced to the quantity still left`
          );
        }
        setStockError(
          parts.length
            ? `${parts.join(". ")}. Please review your cart before paying.`
            : result.issues[0]?.message ||
                "Some items in your cart are no longer available."
        );
        return { ok: false as const, issues: result.issues };
      }
      setStockError("");
      return { ok: true as const, issues: [] as CartStockIssue[] };
    } catch (err) {
      const network = isLikelyNetworkFailure(err);
      // Background check on page load: stay quiet; the checkout button checks again.
      if (network && opts?.quietNetworkError) {
        return { ok: false as const, issues: [] as CartStockIssue[] };
      }
      const msg = network
        ? friendlyNetworkMessage("check stock")
        : err instanceof Error
          ? err.message
          : "Could not check stock";
      setStockError(msg);
      return { ok: false as const, issues: [] as CartStockIssue[] };
    } finally {
      setChecking(false);
    }
  }, [items, reconcileStock]);

  useEffect(() => {
    if (opts?.auto === false) return;
    if (items.length === 0) {
      ranForKey.current = "";
      setIssues([]);
      setStockError("");
      return;
    }
    const key = items
      .map((i) => `${i.id}:${i.quantity}`)
      .sort()
      .join("|");
    if (key === ranForKey.current) return;
    ranForKey.current = key;
    void validate({ quietNetworkError: true });
  }, [items, opts?.auto, validate]);

  return { checking, stockError, issues, validate, setStockError };
}
