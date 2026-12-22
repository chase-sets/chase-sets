import { ebayHosts, type EbayGrant } from "../../ebay-connection/domain/configuration";
import { readEbayProviderJson } from "../../ebay-connection/api/provider";
import {
  EbayOrderReadError,
  ebayOrderReading,
  parseEbayOrderPage,
  type EbayOrderLine,
  type EbayOrderWindow,
} from "../domain/orders";

/**
 * Every order line eBay created in a window. A list that shrinks or comes back short while it is read
 * may have skipped an order, so the whole window is read again later instead of being trusted.
 */
export async function readEbayOrders(
  transport: typeof fetch,
  grant: EbayGrant,
  window: Pick<EbayOrderWindow, "from" | "to">,
  signal: AbortSignal,
): Promise<readonly EbayOrderLine[]> {
  const { maximumPageBytes, maximumPages, pageSize } = ebayOrderReading;
  const lines: EbayOrderLine[] = [];
  let total = 0;
  for (let offset = 0; offset === 0 || offset < total; offset += pageSize) {
    const url = new URL(`${ebayHosts(grant.environment).api}/sell/fulfillment/v1/order`);
    url.search = new URLSearchParams({
      filter: `creationdate:[${window.from.toISOString()}..${window.to.toISOString()}]`,
      limit: String(pageSize),
      offset: String(offset),
    }).toString();
    const page = parseEbayOrderPage(await readPage(transport, url, grant.accessToken, maximumPageBytes, signal));
    if (page.total > pageSize * maximumPages) throw new EbayOrderReadError("too-many-orders");
    if (page.total < total || page.orders !== Math.min(pageSize, Math.max(0, page.total - offset)))
      throw new EbayOrderReadError("unavailable");
    total = page.total;
    lines.push(...page.lines);
  }
  return lines;
}

async function readPage(
  transport: typeof fetch,
  url: URL,
  accessToken: string,
  maximumBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  let response: Response;
  try {
    response = await transport(url, {
      signal,
      redirect: "error",
      cache: "no-store",
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
    });
  } catch {
    throw new EbayOrderReadError("unavailable");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new EbayOrderReadError(response.status === 401 || response.status === 403 ? "access-denied" : "unavailable");
  }
  try {
    return await readEbayProviderJson(response, maximumBytes);
  } catch {
    throw new EbayOrderReadError(signal.aborted ? "unavailable" : "unreadable");
  }
}
