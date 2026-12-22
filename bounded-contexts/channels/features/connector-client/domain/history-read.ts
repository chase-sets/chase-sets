import { assertClosedRecord } from "../../connections/domain/validation";
import {
  historyReference,
  historyPageSize,
  assertHistoryResult,
  historicalDetail,
  orderShipping,
  type HistoryWork,
  type HistoryResult,
} from "../../tcgplayer-orders/domain/history";

type Ports = {
  request(request: Request): Promise<Response>;
  permitted(): Promise<boolean>;
  now(): number;
  /** Seller-local sign-in evidence: never the session, only signed in or out. */
  signedIn?(signedIn: boolean): Promise<void> | void;
};
const origin = "https://order-management-api.tcgplayer.com/orders/";
class SignIn extends Error {}
class Missing extends Error {}
class Unreadable extends Error {}
export type HistoryCache = { current?: { connectionId: string; scanId: string; seller: string; sellerKey: string } };
async function digest(value: unknown) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function signature(row: Record<string, unknown>) {
  // The search page can contain buyer details. Only lifecycle, date and money
  // participate in the change signal. Incomplete summaries always need a read.
  const { orderDate, orderStatus, productAmount, shippingAmount, totalAmount } = row;
  if (
    typeof orderDate !== "string" ||
    typeof orderStatus !== "string" ||
    ![productAmount, shippingAmount, totalAmount].every(Number.isFinite)
  )
    return null;
  return digest([orderDate, orderStatus, productAmount, shippingAmount, totalAmount]);
}
function invalid(): never {
  throw new Error("history-unavailable");
}

export function parseHistoryWork(value: unknown): HistoryWork {
  assertClosedRecord(
    value,
    ["scanId", "lease", "offset", "seller", "orderNumber", "expiresAt", "newOrders", "shipping"],
    "history work",
  );
  const { scanId, lease, offset, seller, orderNumber, expiresAt } = value;
  if (
    typeof scanId !== "string" ||
    typeof lease !== "string" ||
    ![scanId, lease].every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) ||
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 1_000_000 ||
    (seller !== null && (typeof seller !== "string" || !/^[0-9a-f]{64}$/.test(seller))) ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt)
  )
    invalid();
  if (orderNumber !== null) historyReference(orderNumber);
  const work = { scanId, lease, offset, seller, orderNumber, expiresAt };
  const newOrders = Object.hasOwn(value, "newOrders");
  const shipping = Object.hasOwn(value, "shipping");
  if (newOrders && (value.newOrders !== true || orderNumber !== null)) invalid();
  if (shipping && (value.shipping !== true || orderNumber === null)) invalid();
  return { ...work, ...(newOrders ? { newOrders: true } : {}), ...(shipping ? { shipping: true } : {}) };
}

// Use the signed-in browser only. Neither the session lookup nor a raw provider
// response goes into storage, logs, a dispatch journal or a platform request.
export async function readHistory(
  work: HistoryWork,
  connectionId: string,
  ports: Ports,
  cache: HistoryCache = {},
): Promise<HistoryResult> {
  async function read(url: string, body?: object, detail = false) {
    if (!(await ports.permitted()) || ports.now() + 12_000 >= work.expiresAt) invalid();
    const response = await ports.request(
      new Request(url, {
        redirect: "error",
        credentials: "include",
        cache: "no-store",
        // Includes waiting for the connection slot. The coordinator starts
        // the ten-second network timeout only when the request is sent.
        signal: AbortSignal.timeout(25_000),
        ...(body
          ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      }),
    );
    if (detail && response.status === 404) throw new Missing();
    if (response.status === 401 || response.status === 403) throw new SignIn();
    if (
      response.status !== 200 ||
      response.redirected ||
      !response.body ||
      !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")
    )
      invalid();
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let text = "";
    for (let item = await reader.read(); !item.done; item = await reader.read()) {
      bytes += item.value.byteLength;
      if (bytes > 1_048_576) {
        await reader.cancel();
        invalid();
      }
      text += decoder.decode(item.value, { stream: true });
    }
    try {
      return JSON.parse(text + decoder.decode());
    } catch {
      throw new Unreadable();
    }
  }
  // Another seller's session is no recovery for the bound seller, and it replaces an earlier positive.
  async function wrongSeller() {
    await ports.signedIn?.(false);
    return { kind: "wrong-seller" } as const;
  }
  try {
    if (!cache.current || cache.current.connectionId !== connectionId || cache.current.scanId !== work.scanId) {
      const session = await read("https://sp-api.tcgplayer.com/account/auth-detail?api-version=1.0");
      const sellerKey = session?.seller?.sellerKey;
      if (typeof sellerKey !== "string" || !sellerKey.trim() || sellerKey.length > 512) throw new SignIn();
      const seller = await digest([connectionId, sellerKey]);
      if (work.seller !== null && seller !== work.seller) return await wrongSeller();
      cache.current = { connectionId, scanId: work.scanId, seller, sellerKey };
      // Signed in only once the session decoded to a seller and that seller is the bound one.
      await ports.signedIn?.(true);
    }
    const { seller, sellerKey } = cache.current;
    if (work.seller !== null && seller !== work.seller) return await wrongSeller();
    if (work.orderNumber !== null) {
      const detail = await read(origin + encodeURIComponent(work.orderNumber) + "?api-version=2.0", undefined, true);
      try {
        const order = historicalDetail(detail);
        if (order.orderNumber !== work.orderNumber) invalid();
        // The address leaves the browser only for an order the server hands to packing.
        return { kind: "detail", seller, order, ...(work.shipping ? { shipping: orderShipping(detail) } : {}) };
      } catch {
        throw new Unreadable();
      }
    }
    const page = await read(origin + "search?api-version=2.0", {
      searchRange: "LastThreeMonths",
      filters: { sellerKey, ...(work.newOrders ? { orderStatuses: ["ReadyToShip"] } : {}) },
      sortBy: [{ sortingType: "orderDate", direction: "ascending" }],
      from: work.offset,
      size: historyPageSize,
    });
    try {
      if (!Array.isArray(page.orders) || page.orders.length > historyPageSize) invalid();
      const result = {
        kind: "page",
        seller,
        total: page.totalOrders,
        signatures: await Promise.all(page.orders.map(signature)),
        references: page.orders.map((order: { orderNumber: unknown }) => order.orderNumber),
      };
      assertHistoryResult(result);
      return result;
    } catch {
      throw new Unreadable();
    }
  } catch (error) {
    if (error instanceof Missing) return { kind: "missing" };
    if (error instanceof Unreadable) return { kind: "unreadable" };
    delete cache.current;
    if (error instanceof SignIn) await ports.signedIn?.(false);
    return { kind: error instanceof SignIn ? "sign-in" : "unavailable" };
  }
}
