import type { ListResponse } from "@chase-sets/http/responses";
import {
  headersToRecord,
  type CatalogAuthoringClientTransport,
} from "../../../support/shell-support/api/authoring-client-transport";
import type { productContentRoutes } from "../api/route";

type ContentServices = Parameters<typeof productContentRoutes>[0];
type ContentResult<K extends Exclude<keyof ContentServices, "projectors">> = Awaited<ReturnType<ContentServices[K]>>;
type ContentList<
  K extends
    | "listProductContentTypes"
    | "listProductContentInclusionPolicies"
    | "listProductContentsForContainer"
    | "listProductContainersForContained",
> = ListResponse<ContentResult<K>[number]>;

export function createProductContentsClient({
  baseUrl,
  configuredFetch,
  headers,
  parseJsonResponse,
}: Pick<CatalogAuthoringClientTransport, "headers" | "parseJsonResponse"> & {
  baseUrl: string;
  configuredFetch: typeof globalThis.fetch;
}) {
  return {
    async listProductContentTypes<T = ContentList<"listProductContentTypes">>(): Promise<T> {
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/product-contents/content-types`, {
        method: "GET",
        headers: headersToRecord(headers),
      });
      return parseJsonResponse<T>(response);
    },
    async listProductContentInclusionPolicies<T = ContentList<"listProductContentInclusionPolicies">>(): Promise<T> {
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/product-contents/inclusion-policies`, {
        method: "GET",
        headers: headersToRecord(headers),
      });
      return parseJsonResponse<T>(response);
    },
    async listProductContentsForContainer<T = ContentList<"listProductContentsForContainer">>(id: string): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/product-contents/containers/${encodeURIComponent(id)}`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async getProductContentsAuthoringState<T = ContentResult<"readProductContentsAuthoringState">>(
      id: string,
      containerSelectedOptions?: unknown,
    ): Promise<T> {
      const query =
        containerSelectedOptions === undefined
          ? ""
          : `?containerSelectedOptions=${encodeURIComponent(JSON.stringify(containerSelectedOptions))}`;
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/product-contents/containers/${encodeURIComponent(id)}/authoring${query}`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async listProductContainersForContained<T = ContentList<"listProductContainersForContained">>(
      id: string,
    ): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/product-contents/contained/${encodeURIComponent(id)}`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async replaceProductContents<T = ContentResult<"replaceProductContents">>(id: string, body: unknown): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/product-contents/containers/${encodeURIComponent(id)}`,
        {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify(body),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async removeProductContents<T = ContentResult<"removeProductContents">>(id: string, body: unknown): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/product-contents/containers/${encodeURIComponent(id)}`,
        {
          method: "DELETE",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify(body),
        },
      );
      return parseJsonResponse<T>(response);
    },
  };
}
