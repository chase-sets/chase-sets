import { headersToRecord } from "../../../../support/shell-support/api/authoring-client-transport";
import type { SourceObservationClientTransport } from "./transport";

export function createSourceObservationWorkbenchClient({
  sourceObservations,
  baseUrl,
  configuredFetch,
  headers,
  queryFromString,
  parseJsonResponse,
}: SourceObservationClientTransport) {
  return {
    async listSourceObservations<T>(query: string): Promise<T> {
      const response = await sourceObservations.$get({
        query: queryFromString(query),
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async listSourceObservationIntegrationScopes<T>(query: string): Promise<T> {
      const response = await sourceObservations["integration-scopes"].$get({
        query: queryFromString(query),
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async listSourceObservationIntegrationOptions<T>(query: string): Promise<T> {
      const response = await sourceObservations["integration-options"].$get({
        query: queryFromString(query),
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async getCatalogIntegrationControlPlaneReadiness<T>(): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/integration-control-plane/readiness`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async getCatalogIntegrationControlPlaneOverview<T>(audience?: "full" | "daily"): Promise<T> {
      // The daily import surface passes `daily` to fetch the audit-lifecycle-trimmed
      // overview it actually renders; the other surfaces omit it and receive
      // the full overview their evidence slices cite.
      const query = audience === "daily" ? "?audience=daily" : "";
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/integration-control-plane/overview${query}`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    // The Catalog API composes the integrations workbench for one audience
    // surface from the admin route location (path and query).
    async getCatalogPrimaryWorkbenchSurface<T>(
      surface: "daily" | "governance" | "health",
      location: string,
    ): Promise<T> {
      const query = new URLSearchParams({ location });
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/workbench-surfaces/${encodeURIComponent(surface)}?${query.toString()}`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async getCatalogPrimaryWorkbenchDeferredSourceOptions<T>(location: string): Promise<T> {
      const query = new URLSearchParams({ location });
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/workbench-surfaces/daily/source-options?${query.toString()}`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async getCatalogPrimaryWorkbenchDeferredImportPreview(
      location: string,
    ): Promise<import("../../api/admin/daily-import-preview").CatalogDailyImportPreview> {
      const query = new URLSearchParams({ location });
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/workbench-surfaces/daily/import-preview?${query}`,
        { method: "GET", headers: headersToRecord(headers) },
      );
      return parseJsonResponse(response);
    },
    async recordCatalogControlPlaneEvent<T>(event: unknown): Promise<T> {
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/source-observations/control-plane-events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headersToRecord(headers),
        },
        body: JSON.stringify(event),
      });
      return parseJsonResponse<T>(response);
    },
    async listSourceObservationProviderProfiles<T>(): Promise<T> {
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/source-observations/provider-profiles`, {
        method: "GET",
        headers: headersToRecord(headers),
      });
      return parseJsonResponse<T>(response);
    },
    async getSourceObservationProviderProfileAuthoringModel<T>(
      providerKey: string,
      profileVersion: string,
    ): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/provider-profiles/${encodeURIComponent(providerKey)}/${encodeURIComponent(profileVersion)}/authoring`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async createSourceObservationProviderProfile<T>(version: unknown): Promise<T> {
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/source-observations/provider-profiles`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headersToRecord(headers),
        },
        body: JSON.stringify({ version }),
      });
      return parseJsonResponse<T>(response);
    },
    async updateSourceObservationProviderProfileSection<T>(
      providerKey: string,
      profileVersion: string,
      section: string,
      fields: Readonly<Record<string, string>>,
      sectionFingerprint: string,
    ): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/provider-profiles/${encodeURIComponent(providerKey)}/${encodeURIComponent(profileVersion)}/sections/${encodeURIComponent(section)}`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
            "if-match": `"${sectionFingerprint}"`,
          },
          body: JSON.stringify({ fields }),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async dryRunSourceObservationProviderProfile<T>(
      providerKey: string,
      profileVersion: string,
      payload: unknown,
    ): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/provider-profiles/${encodeURIComponent(providerKey)}/${encodeURIComponent(profileVersion)}/dry-run`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify({ payload }),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async cloneSourceObservationProviderProfile<T>(
      providerKey: string,
      profileVersion: string,
      body: unknown,
    ): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/provider-profiles/${encodeURIComponent(providerKey)}/${encodeURIComponent(profileVersion)}/clone`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify(body),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async activateSourceObservationProviderProfile<T>(providerKey: string, profileVersion: string): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/provider-profiles/${encodeURIComponent(providerKey)}/${encodeURIComponent(profileVersion)}/activate`,
        {
          method: "POST",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async getSourceObservationProviderProfileLifecycleImpact<T>(
      providerKey: string,
      profileVersion: string,
      operation: "activation" | "rollback" | "deprecate" | "retire",
    ): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/provider-profiles/${encodeURIComponent(providerKey)}/${encodeURIComponent(profileVersion)}/lifecycle-impact?operation=${encodeURIComponent(operation)}`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async rollbackSourceObservationProviderProfile<T>(
      providerKey: string,
      profileVersion: string,
      lifecycleConfirmation: string | null,
    ): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/provider-profiles/${encodeURIComponent(providerKey)}/${encodeURIComponent(profileVersion)}/rollback`,
        {
          method: "POST",
          headers: { ...headersToRecord(headers), "content-type": "application/json" },
          body: JSON.stringify({ lifecycleConfirmation }),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async retireSourceObservationProviderProfile<T>(
      providerKey: string,
      profileVersion: string,
      lifecycleConfirmation: string | null,
    ): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/provider-profiles/${encodeURIComponent(providerKey)}/${encodeURIComponent(profileVersion)}/retire`,
        {
          method: "POST",
          headers: { ...headersToRecord(headers), "content-type": "application/json" },
          body: JSON.stringify({ lifecycleConfirmation }),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async deprecateSourceObservationProviderProfile<T>(
      providerKey: string,
      profileVersion: string,
      lifecycleConfirmation: string | null,
    ): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/provider-profiles/${encodeURIComponent(providerKey)}/${encodeURIComponent(profileVersion)}/deprecate`,
        {
          method: "POST",
          headers: { ...headersToRecord(headers), "content-type": "application/json" },
          body: JSON.stringify({ lifecycleConfirmation }),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async getSourceObservation<T>(id: string): Promise<T> {
      const response = await sourceObservations[":id"].$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async getSourceObservationEvidence<T>(id: string): Promise<T> {
      const response = await sourceObservations[":id"].evidence.$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
  };
}
