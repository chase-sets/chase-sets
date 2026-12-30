import { readEbayProviderJson } from "../../ebay-connection/api/provider";
import type { DelistListingInput, UpdatePriceQuantityInput } from "../../publication-port/domain/contracts";

type Operation = Pick<
  UpdatePriceQuantityInput | DelistListingInput,
  "operationId" | "connectionId" | "channelListingId"
>;
type Body = Record<string, unknown>;
const record = (value: unknown): Body =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Body) : {};
const list = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);
const short = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value).slice(0, 300) : null;

/** Bounded, because eBay decides how much it says. */
const refusedPart = (status: unknown, errors: unknown, about: "item" | "offer" | null = null) => ({
  about,
  status: Number(status),
  errors: list(errors)
    .slice(0, 5)
    .map((error) => ({
      errorId: Number.isSafeInteger(error.errorId) ? Number(error.errorId) : null,
      message: short(error.message),
      longMessage: short(error.longMessage),
      parameters: list(error.parameters)
        .slice(0, 5)
        .map(({ name, value }) => ({ name: short(name), value: short(value) })),
    })),
});

/** What eBay refused in one answer. Null when the answer does not say whether the change was made. */
function refusedParts(response: Response, answer: Body) {
  if (!response.ok) return [refusedPart(response.status, answer.errors)];
  // eBay answers for each part, and a refused part does not make the whole answer an error.
  const parts = list(answer.responses);
  if (parts.length)
    return parts
      .filter(({ statusCode }) => statusCode !== 200 && statusCode !== 204)
      .slice(0, 5)
      .map((part) => refusedPart(part.statusCode, part.errors, part.offerId ? "offer" : "item"));
  // An ended listing is answered with its number.
  if (answer.listingId) return [];
  const errors = answer.errors ?? answer.warnings;
  return list(errors).length ? [refusedPart(response.status, errors)] : null;
}

/**
 * Passes every answer on with its status and content, and logs eBay's own reason for what it refused: the operation
 * itself keeps only one of our own codes. Never logs a token, an offer number or an answer that refused nothing.
 */
export function loggingEbayRefusals(transport: typeof fetch, operation: Operation): typeof fetch {
  return async (input, init) => {
    const response = await transport(input, init);
    const method = init?.method ?? "GET";
    if (response.ok && method === "GET") return response;
    // Read once and handed on, because half of a cloned body can't be given up without the other. One that can't be
    // read is handed on empty, which is as unreadable.
    const answer = await readEbayProviderJson(response, 256 * 1024, true).then(record, () => null);
    const handedOn = new Response(answer && JSON.stringify(answer), { status: response.status });
    const refused = answer || !response.ok ? refusedParts(response, answer ?? {}) : null;
    if (refused && !refused.length) return handedOn;
    const { operationId, connectionId, channelListingId } = operation;
    const path = new URL(String(input)).pathname.replace("/sell/inventory/v1/", "").replace(/\/[^/]+/u, "/{id}");
    console.warn(
      refused
        ? "[channels] eBay refused a change to a listing"
        : "[channels] eBay's answer to a change of a listing could not be read",
      JSON.stringify({
        operationId,
        connectionId,
        channelListingId,
        call: `${method} ${path}`,
        ...(refused ? { refused } : { status: response.status }),
      }),
    );
    return handedOn;
  };
}
