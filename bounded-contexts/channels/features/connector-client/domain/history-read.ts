import { assertClosedRecord } from "../../connections/domain/validation";
import {
  historyReference,
  historyPageSize,
  assertHistoryResult,
  historicalDetail,
  type HistoryWork,
  type HistoryResult,
} from "../../tcgplayer-orders/domain/history";

type Ports = {
  request(request: Request): Promise<Response>;
  wait(ms: number, signal: AbortSignal): Promise<void>;
  permitted(): Promise<boolean>;
  now(): number;
};
const origin = "https://order-management-api.tcgplayer.com/orders/";
class SignIn extends Error {}
function invalid(): never {
  throw new Error("history-unavailable");
}

export function parseHistoryWork(value: unknown): HistoryWork {
  assertClosedRecord(value, ["lease", "offset", "seller", "orderNumber", "expiresAt"], "history work");
  const { lease, offset, seller, orderNumber, expiresAt } = value;
  if (
    typeof lease !== "string" ||
    !/^[a-f0-9-]{36}$/.test(lease) ||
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
  return { lease, offset, seller, orderNumber, expiresAt };
}

// Use the signed-in browser only. Neither the session lookup nor a raw provider
// response goes into storage, logs, a dispatch journal or a platform request.
export async function readHistory(work: HistoryWork, connectionId: string, ports: Ports): Promise<HistoryResult> {
  async function read(url: string, body?: object) {
    if (!(await ports.permitted()) || ports.now() + 12_000 >= work.expiresAt) invalid();
    const response = await ports.request(
      new Request(url, {
        redirect: "error",
        credentials: "include",
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
        ...(body
          ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      }),
    );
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
    return JSON.parse(text + decoder.decode());
  }
  try {
    const session = await read("https://sp-api.tcgplayer.com/account/auth-detail?api-version=1.0");
    const sellerKey = session?.seller?.sellerKey;
    if (typeof sellerKey !== "string" || !sellerKey.trim() || sellerKey.length > 512) throw new SignIn();
    const hash = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify([connectionId, sellerKey])),
    );
    const seller = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (work.seller !== null && seller !== work.seller) return { kind: "wrong-seller" };
    await ports.wait(10_000, AbortSignal.timeout(20_000));
    if (work.orderNumber !== null) {
      const order = historicalDetail(await read(origin + encodeURIComponent(work.orderNumber) + "?api-version=2.0"));
      if (order.orderNumber !== work.orderNumber) invalid();
      return { kind: "detail", seller, order };
    }
    const page = await read(origin + "search?api-version=2.0", {
      searchRange: "LastThreeMonths",
      filters: { sellerKey },
      sortBy: [{ sortingType: "orderDate", direction: "ascending" }],
      from: work.offset,
      size: historyPageSize,
    });
    const result = {
      kind: "page",
      seller,
      total: page.totalOrders,
      references: page.orders.map((order: { orderNumber: unknown }) => order.orderNumber),
    };
    assertHistoryResult(result);
    return result;
  } catch (error) {
    return { kind: error instanceof SignIn ? "sign-in" : "unavailable" };
  }
}
