"use client";

import { useCallback, useEffect, useState } from "react";
import { useCart } from "@/context/CartContext";
import {
  apiHoldCheckoutStock,
  cartItemsForStockCheck,
  friendlyNetworkMessage,
  isLikelyNetworkFailure,
  untilReachable,
} from "@/lib/api";
import { getCheckoutSessionId } from "@/lib/checkoutSession";

/**
 * Locks cart lines for 5 minutes while the shopper is on checkout / payment.
 * Refreshes the hold every 2 minutes so slow payers keep their reservation.
 */
export function useCheckoutStockHold() {
  const { items } = useCart();
  const [holding, setHolding] = useState(false);
  const [holdError, setHoldError] = useState("");
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);

  const reserve = useCallback(async () => {
    if (items.length === 0) {
      setExpiresAt(null);
      setHoldError("");
      return { ok: true as const };
    }
    setHolding(true);
    try {
      const result = await untilReachable(() =>
        apiHoldCheckoutStock(cartItemsForStockCheck(items), getCheckoutSessionId())
      );
      setExpiresAt(result.expiresAt);
      setHoldError("");
      return { ok: true as const, expiresAt: result.expiresAt };
    } catch (err) {
      const msg = isLikelyNetworkFailure(err)
        ? friendlyNetworkMessage("reserve your items")
        : err instanceof Error
          ? err.message
          : "Could not reserve stock";
      setHoldError(msg);
      return { ok: false as const };
    } finally {
      setHolding(false);
    }
  }, [items]);

  useEffect(() => {
    void reserve();
    const refresh = window.setInterval(() => {
      void reserve();
    }, 2 * 60 * 1000);
    return () => window.clearInterval(refresh);
  }, [reserve]);

  useEffect(() => {
    if (!expiresAt) {
      setSecondsLeft(null);
      return;
    }
    const tick = () => {
      const ms = new Date(expiresAt).getTime() - Date.now();
      setSecondsLeft(Math.max(0, Math.ceil(ms / 1000)));
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [expiresAt]);

  const holdLabel =
    secondsLeft === null
      ? null
      : secondsLeft <= 0
        ? "Reservation expired. Tap continue / submit again to reserve for another 5 minutes."
        : `Reserved for you: ${Math.floor(secondsLeft / 60)}:${String(
            secondsLeft % 60
          ).padStart(2, "0")} left to finish payment`;

  return { holding, holdError, expiresAt, secondsLeft, holdLabel, reserve };
}
