import { MarketplaceListingRequestError } from "./listing-request-error";

export type QueryRequest = Readonly<{ req: Readonly<{ query(name: string): string | undefined }> }>;

/** A page's size and start, in whole numbers. The read itself keeps the size within its range. */
export function parsePage(c: QueryRequest, defaultLimit: number) {
  const limit = Number(c.req.query("limit") ?? defaultLimit);
  const offset = Number(c.req.query("offset") ?? 0);
  if (!Number.isInteger(limit) || !Number.isSafeInteger(offset))
    throw new MarketplaceListingRequestError("query-invalid", "The limit and the offset must be whole numbers.");
  return { limit, offset };
}
