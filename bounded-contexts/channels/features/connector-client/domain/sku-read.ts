import { tcgplayerSkuFactsFromProductDetail } from "@chase-sets/tcgplayer-market-observations/sku-facts";
import type { SkuReadOutcome, SkuReadResult, SkuReadWork } from "../../connector-feed/domain/sku-reads";

type Ports = {
  request(request: Request): Promise<Response>;
  wait(ms: number, signal: AbortSignal): Promise<void>;
  permitted(): Promise<boolean>;
};
const origin = "https://mp-search-api.tcgplayer.com/v2/product/";
const maxDetailBytes = 4 * 1024 * 1024;
/** One product read a second, the pace the founder's own automation used against this endpoint. */
const paceMs = 1_000;
class Stop extends Error {}
class Unreadable extends Error {}

/** Reads one product's public detail without the seller's TCGplayer session. */
async function readDetail(productId: string, ports: Ports): Promise<unknown> {
  let response: Response;
  try {
    response = await ports.request(
      new Request(origin + productId + "/details", {
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      }),
    );
  } catch {
    throw new Error("sku-read-unavailable");
  }
  // A throttle or refusal ends this batch: nothing more is read until the next claim.
  if (response.status === 401 || response.status === 403 || response.status === 429) throw new Stop();
  if (response.status !== 200 || response.redirected) throw new Error("sku-read-unavailable");
  if (!response.body || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? ""))
    throw new Unreadable();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (let item = await reader.read(); !item.done; item = await reader.read()) {
      bytes += item.value.byteLength;
      if (bytes > maxDetailBytes) {
        await reader.cancel();
        throw new Unreadable();
      }
      text += decoder.decode(item.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (error instanceof Unreadable || error instanceof SyntaxError || error instanceof TypeError)
      throw new Unreadable();
    throw new Error("sku-read-unavailable");
  }
}

/**
 * Reads each claimed product's detail once, a second apart, and reports what it says about each
 * claimed SKU. Only the structured SKU entry counts: a detail for another product is unreadable,
 * and a throttle, refusal, lost permission or network failure is incomplete, never a guess. No
 * response body leaves this call; each result carries only the SKU's provider facts.
 */
export async function readSkus(work: readonly SkuReadWork[], ports: Ports): Promise<readonly SkuReadResult[]> {
  const outcomes = new Map<string, SkuReadOutcome>();
  const products = [...new Set(work.map((item) => item.productId))];
  for (const [index, productId] of products.entries()) {
    const skus = work.filter((item) => item.productId === productId);
    let observe: (skuId: string) => SkuReadOutcome;
    try {
      if (index > 0) await ports.wait(paceMs, AbortSignal.timeout(paceMs + 5_000));
      if (!(await ports.permitted())) throw new Stop();
      const detail = await readDetail(productId, ports);
      const named =
        detail !== null && typeof detail === "object" && "productId" in detail ? String(detail.productId) : null;
      observe = (skuId) =>
        named === productId ? tcgplayerSkuFactsFromProductDetail(detail, skuId) : { kind: "unreadable" };
    } catch (error) {
      if (error instanceof Stop) break;
      const kind = error instanceof Unreadable ? "unreadable" : "incomplete";
      observe = () => ({ kind });
    }
    for (const sku of skus) outcomes.set(sku.skuId, observe(sku.skuId));
  }
  return work.map(({ skuId, evidenceDigest, claim }) => ({
    skuId,
    evidenceDigest,
    claim,
    outcome: outcomes.get(skuId) ?? { kind: "incomplete" },
  }));
}
