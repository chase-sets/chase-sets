import { tcgplayerSkuFactsFromProductDetail } from "@chase-sets/tcgplayer-market-observations/sku-facts";
import type { SkuReadAdmission, SkuReadClaim, SkuReadOutcome } from "../../connector-feed/domain/sku-reads";
import { budgetedRetryAfterSeconds, retryAfterSeconds as parseRetryAfter } from "./provider-budget";

type Ports = {
  /**
   * Every provider request goes through this port: the connection's shared provider budget spaces
   * it from every other TCGplayer read and holds it through a cooldown. It calls `build` only in
   * its slot, so the request's timeout starts when it is sent. `inTime` is asked in the slot after
   * every wait, directly before the send, and by the transport after its own permission check,
   * directly before fetch: false refuses the request. `signal` gives up waiting for a slot.
   */
  send(build: () => Request, inTime: () => boolean, signal: AbortSignal): Promise<Response>;
  permitted(): Promise<boolean>;
  /**
   * The deadline's clock, in epoch milliseconds: never earlier than server time now. The claim's
   * server time plus the longest of monotonic and wall-clock time since the claim was asked for.
   */
  now(): number;
  /**
   * Server time now for Retry-After, in epoch milliseconds: the claim's server time plus time since
   * its reply was received, so the time the server took to answer is not counted twice.
   */
  retryNow(): number;
};
const origin = "https://mp-search-api.tcgplayer.com/v2/product/";
const maxDetailBytes = 4 * 1024 * 1024;
/** The backoff reported when TCGplayer throttles the read without saying for how long. */
const defaultThrottleSeconds = 60;
const maxRetryAfterSeconds = 86_400;
/** A read must be able to finish (its 10 s timeout, and some room to report) before the claim's deadline. */
const deadlineMarginMs = 12_000;
/**
 * The one provider request a SKU read may make, judged on a normalized copy right before it is sent:
 * a plain, credential-free GET of one product's public detail on the product host, never redirected.
 * Anything else throws, so the read is reported incomplete and never reaches another host.
 */
export function admittedSkuRead(input: Request): Request {
  const request = new Request(input);
  const url = new URL(request.url);
  if (
    request.method !== "GET" ||
    url.origin !== new URL(origin).origin ||
    !/^\/v2\/product\/[1-9]\d{0,18}\/details$/.test(url.pathname) ||
    url.search !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    request.redirect !== "error" ||
    request.credentials !== "omit"
  )
    throw new Error("sku-read-refused");
  return request;
}
class Throttled extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("sku-read-throttled");
  }
}
class Unreadable extends Error {}
class Expired extends Error {}

/**
 * The backoff to report for TCGplayer's Retry-After, in whole seconds: delta seconds or an HTTP date
 * read against server time `now`, a minute when it is missing or unusable, at most a day.
 */
export function retryAfterSeconds(value: string | null, now: number): number {
  return reportable(parseRetryAfter(value, now));
}
function reportable(seconds: number | null): number {
  return seconds === null || seconds < 1 ? defaultThrottleSeconds : Math.min(seconds, maxRetryAfterSeconds);
}

/**
 * Reads one product's public detail without the seller's TCGplayer session. The deadline is checked
 * before the request, again in the budget's slot after any wait for it, and by the transport after
 * its own waits (its permission check), directly before the request leaves, so no wait can carry a
 * stale claim to TCGplayer.
 */
async function readDetail(productId: string, expiresAt: number, ports: Ports): Promise<unknown> {
  const left = () => expiresAt - deadlineMarginMs - ports.now();
  const inTime = () => left() > 0;
  if (!inTime()) throw new Expired();
  let response: Response;
  try {
    response = await ports.send(
      () =>
        new Request(origin + productId + "/details", {
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          signal: AbortSignal.timeout(10_000),
        }),
      inTime,
      // Stop waiting for a slot once the claim has expired. Not sooner: a read sent in time
      // finishes (its 10 s timeout) inside the margin, and its answer must not be dropped.
      AbortSignal.timeout(Math.max(0, expiresAt - ports.now())),
    );
  } catch {
    throw new Error("sku-read-unavailable");
  }
  if (response.status === 429 || response.status === 503) {
    // Report the delta the provider budget kept for this throttle, so the server and the
    // connector back off alike; read it here only if the budget never saw the response.
    const kept = budgetedRetryAfterSeconds(response);
    throw new Throttled(
      reportable(kept !== undefined ? kept : parseRetryAfter(response.headers.get("retry-after"), ports.retryNow())),
    );
  }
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
 * Reads the claimed product's detail once and reports what it says about each claimed SKU. A claim
 * names exactly one product, so this makes at most one provider request and never waits itself:
 * the connection's provider budget spaces it from every other TCGplayer read and holds it through a
 * throttle's cooldown, and the server spaces claims, stretched to TCGplayer's Retry-After. Only the
 * structured SKU entry counts: a detail for another product is unreadable, and a throttle, refusal,
 * lost permission, an elapsed deadline or network failure is incomplete, never a guess. No response body leaves this call; each result carries only the SKU's provider facts.
 */
export async function readSkus(claim: SkuReadClaim, ports: Ports): Promise<SkuReadAdmission> {
  const work = claim.items;
  const [productId] = new Set(work.map((item) => item.productId));
  let observe: (skuId: string) => SkuReadOutcome = () => ({ kind: "incomplete" });
  let throttled: number | null = null;
  if (productId !== undefined && work.every((item) => item.productId === productId)) {
    try {
      if (await ports.permitted()) {
        const detail = await readDetail(productId, claim.expiresAt, ports);
        const named =
          detail !== null && typeof detail === "object" && "productId" in detail ? String(detail.productId) : null;
        observe = (skuId) =>
          named === productId ? tcgplayerSkuFactsFromProductDetail(detail, skuId) : { kind: "unreadable" };
      }
    } catch (error) {
      if (error instanceof Throttled) throttled = error.retryAfterSeconds;
      else if (error instanceof Unreadable) observe = () => ({ kind: "unreadable" });
    }
  }
  return {
    results: work.map(({ skuId, evidenceDigest, claim }) => ({
      skuId,
      evidenceDigest,
      claim,
      outcome: observe(skuId),
    })),
    retryAfterSeconds: throttled,
  };
}
