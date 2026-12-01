import type { HonoClientResource } from "@chase-sets/http/hono-client";
import type { CatalogAuthoringClientTransport } from "../../../../support/shell-support/api/authoring-client-transport";

export type SourceObservationClientTransport = Pick<
  CatalogAuthoringClientTransport,
  "headers" | "queryFromString" | "parseJsonResponse"
> & {
  sourceObservations: HonoClientResource;
  baseUrl: string;
  configuredFetch: typeof globalThis.fetch;
};
