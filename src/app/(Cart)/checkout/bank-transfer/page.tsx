"use client";

import { useEffect, useRef, useState, type DragEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import SiteHeader from "@/components/SiteHeader";
import Footer from "@/components/Footer";
import Breadcrumbs from "@/components/Breadcrumbs";
import { useCart } from "@/context/CartContext";
import { BANK_TRANSFER, type BankTransferDetails } from "@/data/payment";
import { formatNaira } from "@/lib/format";
import { fetchPaymentConfig, submitBankTransferOrder } from "@/lib/api";
import { addLocalOrder, mapApiStatus } from "@/data/orders";
import { draftToShippingPayload, loadCheckoutDraft } from "@/lib/checkoutDraft";
import { getShippingMethod } from "@/data/shipping";
import { useCartStockGuard } from "@/hooks/useCartStockGuard";
import { useCheckoutStockHold } from "@/hooks/useCheckoutStockHold";

const COMPRESS_THRESHOLD_BYTES = 1.5 * 1024 * 1024;
const MAX_RECEIPT_DIM = 1600;

/**
 * Downscale large JPEG/PNG/WEBP screenshots on-device so mobile uploads
 * finish quickly on slow connections. Returns the original file for PDF/HEIC
 * or if compression fails.
 */
async function compressReceiptIfNeeded(file: File): Promise<File> {
  const mime = (file.type || "").toLowerCase();
  const isCompressible =
    mime === "image/jpeg" ||
    mime === "image/jpg" ||
    mime === "image/png" ||
    mime === "image/webp";
  if (!isCompressible || file.size <= COMPRESS_THRESHOLD_BYTES) return file;

  try {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("decode failed"));
        el.src = url;
      });
      const longest = Math.max(img.naturalWidth, img.naturalHeight);
      const scale = longest > MAX_RECEIPT_DIM ? MAX_RECEIPT_DIM / longest : 1;
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return file;
      ctx.drawImage(img, 0, 0, w, h);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", 0.82)
      );
      if (!blob || blob.size >= file.size) return file;
      const baseName = (file.name || "receipt").replace(/\.[^.]+$/, "");
      return new File([blob], `${baseName}.jpg`, { type: "image/jpeg" });
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return file;
  }
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  };

  return (
    <button
      type="button"
      onClick={copy}
      aria-label={copied ? `${label} copied` : `Copy ${label}`}
      className="ml-2 inline-flex text-neutral-400 transition-colors hover:text-[#4B0A6B]"
    >
      {copied ? (
        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
          <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
          <rect x="9" y="9" width="11" height="11" rx="2" />
          <path d="M5 15V5a2 2 0 0 1 2-2h10" strokeLinecap="round" />
        </svg>
      )}
    </button>
  );
}

export default function BankTransferPage() {
  const router = useRouter();
  const { items, total, subtotal, fee, shippingMethod } = useCart();
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [draft] = useState(() => loadCheckoutDraft());
  const [bank, setBank] = useState<BankTransferDetails>(BANK_TRANSFER);
  const ship = getShippingMethod(shippingMethod);
  const { checking, stockError, validate } = useCartStockGuard({ auto: false });
  const { holding, holdError, holdLabel, reserve } = useCheckoutStockHold();

  useEffect(() => {
    if (submitting) return;
    if (items.length === 0) router.replace("/cart");
  }, [items.length, router, submitting]);

  useEffect(() => {
    if (!draft.email.trim()) router.replace("/checkout");
  }, [draft.email, router]);

  useEffect(() => {
    fetchPaymentConfig()
      .then((cfg) => {
        setBank({
          bankName: cfg.bank.bankName,
          accountName: cfg.bank.accountName,
          accountNumber: cfg.bank.accountNumber,
        });
      })
      .catch(() => {
        /* keep local fallback */
      });
  }, []);

  const acceptFile = (next: File | null) => {
    setError("");
    if (!next) {
      setFile(null);
      return;
    }
    const mime = (next.type || "").toLowerCase();
    const name = next.name || "";
    const okExt =
      /\.(png|jpe?g|jfif|webp|heic|heif|gif|bmp|tif|tiff|avif|svg|pdf)$/i.test(name);
    // Accept every image/* from phones, PDFs, or files with image/pdf extensions.
    const okType =
      mime.startsWith("image/") ||
      mime === "application/pdf" ||
      mime === "application/x-pdf" ||
      okExt ||
      ((!mime ||
        mime === "application/octet-stream" ||
        mime === "binary/octet-stream") &&
        okExt);
    const okSize = next.size <= 10 * 1024 * 1024;
    if (!okType) {
      setError("Please upload an image or PDF of your payment receipt.");
      return;
    }
    if (!okSize) {
      setError("File must be 10MB or smaller.");
      return;
    }
    setFile(next);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    acceptFile(e.dataTransfer.files?.[0] ?? null);
  };

  const handlePaid = async () => {
    if (!draft.email.trim() || !draft.email.includes("@")) {
      setError("Missing checkout email. Go back and complete billing details.");
      return;
    }
    if (!file) {
      setError("Please upload proof of payment.");
      return;
    }

    setSubmitting(true);
    setError("");
    try {
      const stock = await validate();
      if (!stock.ok) {
        setError(
          stock.issues[0]?.message ||
            "This item is out of stock. Go back to cart and choose another size or product before paying."
        );
        setSubmitting(false);
        return;
      }

      const held = await reserve();
      if (!held.ok) {
        setError(holdError || "Could not keep this item reserved. Please try again.");
        setSubmitting(false);
        return;
      }

      const receiptToUpload = await compressReceiptIfNeeded(file);
      const { order } = await submitBankTransferOrder({
        email: draft.email.trim(),
        items: items.map((i) => ({
          productId: i.productId,
          variantId: i.variantId,
          name: i.name,
          image: i.image,
          price: i.price,
          quantity: i.quantity,
          color: i.color,
          size: i.size || i.variantLabel,
          brand: i.brand,
        })),
        customerNote: draft.customerNote.trim() || undefined,
        shipping: draftToShippingPayload({ ...draft, shippingMethod }),
        receipt: receiptToUpload,
      });

      const invoice = order.invoiceNumber || order.id || order._id || "";
      const orderId = order.id || order._id || invoice;
      const successPayload = {
        orderId,
        invoice,
        email: order.email,
        total: order.total ?? total,
        subtotal,
        fee,
        items: items.map((i) => ({
          name: i.name,
          quantity: i.quantity,
          price: i.price,
        })),
        status: order.status || "pending_verification",
      };
      addLocalOrder({
        id: orderId,
        invoiceNumber: order.invoiceNumber || invoice,
        date: new Date().toISOString(),
        status: mapApiStatus(order.status),
        paymentMethod: "Bank Transfer",
        paymentStatus: order.status === "paid" ? "confirmed" : "pending",
        items: items.map((i) => ({
          name: i.name,
          image: i.image,
          price: i.price,
          quantity: i.quantity,
          color: i.color,
          size: i.size || i.variantLabel,
          brand: i.brand,
        })),
        subtotal,
        fee,
        total: order.total ?? total,
        email: order.email,
        shippingMethod,
        shippingFee: ship.fee,
      });
      // Persist before navigate. Do not clear cart here: empty cart redirects to /cart
      // and races the success page. Success page clears cart + draft.
      try {
        sessionStorage.setItem("ayanfe-checkout-success", JSON.stringify(successPayload));
      } catch {
        /* ignore */
      }
      router.replace(
        `/checkout/success?method=bank_transfer&invoice=${encodeURIComponent(invoice)}&email=${encodeURIComponent(order.email || draft.email.trim())}`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (/failed to fetch|networkerror|load failed|waking up|reach the store|upload your payment proof/i.test(msg)) {
        setError(
          msg ||
            "Could not upload your payment proof. The server may be waking up. Wait a few seconds and try again."
        );
      } else {
        setError(msg || "Could not submit payment proof. Please try again.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (items.length === 0) return null;

  const fullName = [draft.firstName, draft.lastName].filter(Boolean).join(" ").trim();
  const rows = [
    { label: "Amount", value: formatNaira(total), copy: String(total) },
    { label: "Payment Method", value: "Bank Transfer" },
    { label: "Shipment", value: ship.title },
    { label: "Email", value: draft.email },
    ...(fullName ? [{ label: "Name", value: fullName }] : []),
    { label: "Bank Name", value: bank.bankName },
    { label: "Account Name", value: bank.accountName },
    { label: "Account Number", value: bank.accountNumber, copy: bank.accountNumber },
  ];

  return (
    <>
      <SiteHeader />
      <main className="flex-1 bg-[#FAFAFA]">
        <div className="container-page py-8 sm:py-10">
          <Breadcrumbs
            items={[
              { label: "Home", href: "/" },
              { label: "Cart", href: "/cart" },
              { label: "Checkout", href: "/checkout" },
            ]}
          />

          <div className="mx-auto mt-8 max-w-xl">
            <section className="rounded-2xl border border-neutral-200 bg-white p-5 shadow-[0_12px_40px_rgba(0,0,0,0.06)] sm:p-7">
              <Link
                href="/checkout"
                aria-label="Back to checkout"
                className="inline-flex text-neutral-700 transition-colors hover:text-[#4B0A6B]"
              >
                <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
                  <path d="M15 18l-6-6 6-6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </Link>

              <h1 className="mt-4 text-xl font-semibold text-neutral-900 sm:text-2xl">
                Payment Details
              </h1>
              <p className="mt-2 text-sm text-neutral-500">
                Transfer the amount below, upload your receipt, then submit for confirmation.
              </p>
              <div className="mt-4 border-t border-neutral-100" />

              <dl className="mt-5 space-y-4">
                {rows.map((row) => (
                  <div key={row.label} className="flex items-start justify-between gap-4 text-sm">
                    <dt className="text-neutral-500">{row.label}</dt>
                    <dd className="flex items-center text-right font-medium text-neutral-900">
                      {row.value}
                      {row.copy && <CopyButton value={row.copy} label={row.label} />}
                    </dd>
                  </div>
                ))}
              </dl>

              <div className="mt-8">
                <p className="text-sm font-medium text-neutral-800">Upload proof of payment</p>

                <button
                  type="button"
                  onClick={() => inputRef.current?.click()}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragging(true);
                  }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={onDrop}
                  className={`mt-3 flex w-full flex-col items-center justify-center rounded-xl border border-dashed px-4 py-10 text-center transition-colors ${
                    dragging
                      ? "border-[#4B0A6B] bg-[#F3E6F6]/50"
                      : "border-neutral-300 bg-neutral-50 hover:border-[#4B0A6B]/50"
                  }`}
                >
                  <svg viewBox="0 0 24 24" className="h-8 w-8 text-neutral-400" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
                    <path d="M12 16V7m0 0l-3.5 3.5M12 7l3.5 3.5" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M20 16.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-1.5" strokeLinecap="round" />
                  </svg>
                  <p className="mt-3 text-sm text-neutral-700">
                    <span className="font-semibold text-[#4B0A6B]">Click to upload</span> or drag and drop
                  </p>
                  <p className="mt-1 text-xs text-neutral-400">Any image or PDF (max. 10MB)</p>
                  {file && (
                    <p className="mt-3 text-xs font-medium text-[#4B0A6B]">{file.name}</p>
                  )}
                </button>

                <input
                  ref={inputRef}
                  type="file"
                  accept="image/*,application/pdf,.png,.jpg,.jpeg,.jfif,.webp,.heic,.heif,.gif,.bmp,.tif,.tiff,.avif,.pdf"
                  className="sr-only"
                  onChange={(e) => {
                    acceptFile(e.target.files?.[0] ?? null);
                    e.target.value = "";
                  }}
                />

                {holdLabel && !holdError && (
                  <p className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
                    {holdLabel}
                  </p>
                )}
                {(error || stockError || holdError) && (
                  <p className="mt-3 text-xs text-red-600" role="alert">
                    {error || stockError || holdError}
                  </p>
                )}
                {(stockError || holdError) && (
                  <Link
                    href="/cart"
                    className="mt-3 inline-flex text-xs font-semibold text-[#4B0A6B] underline"
                  >
                    Back to cart to update items
                  </Link>
                )}
              </div>

              <button
                type="button"
                onClick={() => void handlePaid()}
                disabled={
                  submitting || checking || holding || Boolean(stockError) || Boolean(holdError)
                }
                className="mt-6 flex w-full items-center justify-center rounded-xl bg-[#4B0A6B] px-5 py-3.5 text-sm font-bold uppercase tracking-wide text-white transition-colors hover:bg-[#3a0854] disabled:opacity-60"
              >
                {checking || holding
                  ? "Reserving stock..."
                  : submitting
                    ? "Submitting for confirmation..."
                    : "Submit for confirmation"}
              </button>
            </section>
          </div>
        </div>
      </main>
      <Footer />
    </>
  );
}
