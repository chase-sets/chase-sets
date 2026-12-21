import { marketEvidenceSellerDigest } from "./market-evidence";

/**
 * Who is signed in to TCGplayer in this browser, for a staged import. The Staged export names no seller, so
 * each bracket of Staged reads is tied to one by the same-session identity read order history and market
 * evidence already use. Only a connection-salted digest of the seller key leaves this module; the key, the
 * response body and the session never do. Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export type StagedSellerIdentity =
  | Readonly<{ kind: "seller"; seller: string }>
  /** Signed out: the read answered 4xx (other than a throttle), or answered without a seller key. */
  | Readonly<{ kind: "signIn" }>
  /** Not read, or not readable: nothing is known about who is signed in. */
  | Readonly<{ kind: "unavailable" }>;

export const stagedSellerIdentityTimeoutMs = 10_000;
const maxBytes = 1_048_576;

/**
 * One identity read. `request` is the shared provider budget's send, so the read is paced and backed off like
 * every other TCGplayer request. It never throws: a failed, refused or cooling-down send is `unavailable`.
 */
export async function readStagedSellerIdentity(
  input: Readonly<{
    url: string;
    connectionId: string;
    signal: AbortSignal;
    request(request: Request): Promise<Response>;
  }>,
): Promise<StagedSellerIdentity> {
  let response: Response;
  try {
    response = await input.request(
      new Request(input.url, {
        method: "GET",
        credentials: "include",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.any([input.signal, AbortSignal.timeout(stagedSellerIdentityTimeoutMs)]),
      }),
    );
  } catch {
    return { kind: "unavailable" };
  }
  const reader = response.body?.getReader();
  try {
    // A throttle is the request budget's to back off, not evidence about the session.
    if (response.status === 429) return { kind: "unavailable" };
    if (response.status >= 400 && response.status < 500) return { kind: "signIn" };
    if (
      response.status !== 200 ||
      response.redirected ||
      !reader ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")
    )
      return { kind: "unavailable" };
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let text = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) return { kind: "unavailable" };
      text += decoder.decode(chunk.value, { stream: true });
    }
    const body: unknown = JSON.parse(text + decoder.decode());
    const sellerKey = (body as { seller?: { sellerKey?: unknown } } | null)?.seller?.sellerKey;
    // A session that names no seller is a signed-out session, as the other seller reads treat it.
    if (typeof sellerKey !== "string" || !sellerKey.trim() || sellerKey.length > 512) return { kind: "signIn" };
    return { kind: "seller", seller: await marketEvidenceSellerDigest(input.connectionId, sellerKey) };
  } catch {
    return { kind: "unavailable" };
  } finally {
    await reader?.cancel().catch(() => {});
  }
}
