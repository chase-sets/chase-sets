import { ebayHosts, type EbayGrant } from "../../ebay-connection/domain/configuration";
import { readEbayProviderJson } from "../../ebay-connection/api/provider";
import {
  EbayOrderReadError,
  ebayOrderReading,
  parseEbayOrders,
  type EbayOrders,
  type EbayOrderWindow,
} from "../domain/orders";
import { ebayListsShipment, ebayShipmentBody, EbayShipmentRefused, type EbayShipment } from "../domain/shipped";
import { parseEbayOpenOrders, parseEbayShipTo, type EbayOpenOrder } from "../domain/shipping";
import { readEbayOrderTotals, type EbayReadOrder } from "../domain/totals";

/**
 * Every order that matches. A list that shrinks, comes back short or repeats an order while it is
 * read may have skipped another, so the whole list is read again later instead
 * of being trusted.
 */
async function readOrders<T>(
  transport: typeof fetch,
  grant: EbayGrant,
  query: Readonly<Record<string, string>>,
  parse: (page: unknown) => EbayOrders<T>,
  signal: AbortSignal,
): Promise<readonly T[]> {
  const { maximumPageBytes, maximumPages, pageSize } = ebayOrderReading;
  const orders: T[] = [];
  const orderIds = new Set<string>();
  let total = 0;
  for (let offset = 0; offset === 0 || offset < total; offset += pageSize) {
    const url = new URL(`${ebayHosts(grant.environment).api}/sell/fulfillment/v1/order`);
    url.search = new URLSearchParams({
      ...query,
      limit: String(pageSize),
      offset: String(offset),
    }).toString();
    const page = parse(await readPage(transport, url, grant.accessToken, maximumPageBytes, signal));
    if (page.total > pageSize * maximumPages) throw new EbayOrderReadError("too-many-orders");
    if (page.total < total || page.orderIds.length !== Math.min(pageSize, Math.max(0, page.total - offset)))
      throw new EbayOrderReadError("unavailable");
    total = page.total;
    orders.push(...page.orders);
    for (const orderId of page.orderIds) orderIds.add(orderId);
  }
  if (orderIds.size !== total) throw new EbayOrderReadError("unavailable");
  return orders;
}

type Window = Pick<EbayOrderWindow, "from" | "to">;

function readBetween(
  transport: typeof fetch,
  grant: EbayGrant,
  date: "creationdate" | "lastmodifieddate",
  { from, to }: Window,
  signal: AbortSignal,
): Promise<readonly EbayReadOrder[]> {
  const filter = `${date}:[${from.toISOString()}..${to.toISOString()}]`;
  const parse = (page: unknown) =>
    parseEbayOrders(page, (order, lines, orderId) => ({ orderId, totals: readEbayOrderTotals(order, lines), lines }));
  return readOrders(transport, grant, { filter }, parse, signal);
}

/** Every order eBay created in a window. */
export const readEbayOrders = (transport: typeof fetch, grant: EbayGrant, window: Window, signal: AbortSignal) =>
  readBetween(transport, grant, "creationdate", window, signal);

/** Every order sold since `soldSince` that eBay last changed in a window. */
export async function readChangedEbayOrders(
  transport: typeof fetch,
  grant: EbayGrant,
  window: Window,
  soldSince: Date,
  signal: AbortSignal,
): Promise<readonly EbayReadOrder[]> {
  const orders = await readBetween(transport, grant, "lastmodifieddate", window, signal);
  return orders.filter(({ lines }) => lines.some((line) => line.soldAt >= soldSince.toISOString()));
}

/** Every order eBay still waits for the seller to ship. */
export const readOpenEbayOrders = (
  transport: typeof fetch,
  grant: EbayGrant,
  signal: AbortSignal,
): Promise<readonly EbayOpenOrder[]> =>
  readOrders(
    transport,
    grant,
    { filter: "orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}" },
    parseEbayOpenOrders,
    signal,
  );

/** Where these orders ship, for up to `ebayOrderReading.namedOrders` of them. */
export const readEbayShipTo = (
  transport: typeof fetch,
  grant: EbayGrant,
  orderIds: readonly string[],
  signal: AbortSignal,
) => readOrders(transport, grant, { orderIds: orderIds.join(",") }, parseEbayShipTo, signal);

/**
 * Marks an order shipped with its tracking number. Safe to repeat: eBay is first asked whether it
 * already has it, because an earlier answer may have been lost.
 */
export async function tellEbayShipped(
  transport: typeof fetch,
  grant: EbayGrant,
  shipment: EbayShipment,
  signal: AbortSignal,
): Promise<void> {
  const url = new URL(
    `${ebayHosts(grant.environment).api}/sell/fulfillment/v1/order/${encodeURIComponent(shipment.orderId)}/shipping_fulfillment`,
  );
  const known = await shipmentAnswer(await ask(transport, url, grant.accessToken, signal));
  if (ebayListsShipment(await readJson(known, ebayOrderReading.maximumPageBytes, signal), shipment.trackingNumber))
    return;
  const taken = await shipmentAnswer(
    await ask(transport, url, grant.accessToken, signal, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(ebayShipmentBody(shipment)),
    }),
  );
  await taken.body?.cancel();
}

/** Tells an answer that will not change from one worth asking for again. */
async function shipmentAnswer(response: Response): Promise<Response> {
  if (response.ok) return response;
  await response.body?.cancel();
  const { status } = response;
  if (status === 401 || status === 408 || status === 409 || status === 429 || status >= 500)
    throw new EbayOrderReadError("unavailable");
  throw new EbayShipmentRefused(status === 403 ? "permission-needed" : status === 404 ? "order-not-found" : "refused");
}

async function ask(
  transport: typeof fetch,
  url: URL,
  accessToken: string,
  signal: AbortSignal,
  { headers, ...init }: RequestInit = {},
): Promise<Response> {
  try {
    return await transport(url, {
      ...init,
      signal,
      redirect: "error",
      cache: "no-store",
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json", ...headers },
    });
  } catch {
    throw new EbayOrderReadError("unavailable");
  }
}

async function readPage(
  transport: typeof fetch,
  url: URL,
  accessToken: string,
  maximumBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await ask(transport, url, accessToken, signal);
  if (!response.ok) {
    await response.body?.cancel();
    throw new EbayOrderReadError(response.status === 401 || response.status === 403 ? "access-denied" : "unavailable");
  }
  return readJson(response, maximumBytes, signal);
}

async function readJson(response: Response, maximumBytes: number, signal: AbortSignal): Promise<unknown> {
  try {
    return await readEbayProviderJson(response, maximumBytes);
  } catch {
    throw new EbayOrderReadError(signal.aborted ? "unavailable" : "unreadable");
  }
}
