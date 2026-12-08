import type { HonoClientResource } from "@chase-sets/http/hono-client";
import { attachResponseMetadata } from "@chase-sets/http/responses";
import { parseJsonResponse, PricingApiError, pricingWriteHeaders } from "../../../support/request-support/transport";
import type { RepricingDryRunBody } from "../../repricing-engine/api/dry-run";
import {
  parseRepricingConfigurationReceipt,
  parseRepricingConfigurationStatus,
  type RepricingConfigurationReceipt,
  type RepricingConfigurationStatus,
  type RepricingHaltReceipt,
  type RepricingPolicyReceipt,
} from "../domain/configuration-receipt";
import { parseRepricingHaltState, parseRepricingPolicyState } from "../domain/configuration-state";
import type { RepricingPolicyState } from "../domain/domain";
import type { RepricingHaltState } from "../domain/halt";
import type {
  RepricingAuthoringPrerequisites,
  RepricingScopePreview,
  RepricingScopePreviewInput,
  getRepricingBudget,
  listRepricingCategories,
} from "../read-model/controls";
import { parseConfigurationResponse } from "./configuration-response";

export type RepricingPolicyListItem = RepricingPolicyState &
  Readonly<{ changesUsedToday: number; configuration?: RepricingConfigurationStatus<RepricingPolicyState> }>;
export type RepricingBudget = Readonly<Awaited<ReturnType<typeof getRepricingBudget>>>;

export function createRepricingPoliciesClient(policies: HonoClientResource, headers: HeadersInit | undefined) {
  return {
    async listRepricingPolicies(): Promise<readonly RepricingPolicyListItem[]> {
      const response = await policies.$get({ header: headers });
      const body: unknown = await parseJsonResponse(response);
      if (!Array.isArray(body)) throw new PricingApiError(502, { error: { code: "invalid_configuration_status" } });
      return attachResponseMetadata(
        body.map((value) => {
          const state = parseRepricingPolicyState(value);
          if (
            !value ||
            typeof value !== "object" ||
            !("configuration" in value) ||
            !("changesUsedToday" in value) ||
            !Number.isSafeInteger(value.changesUsedToday) ||
            value.changesUsedToday < 0
          )
            throw new PricingApiError(502, { error: { code: "invalid_configuration_status" } });
          return {
            ...state,
            changesUsedToday: value.changesUsedToday,
            configuration: parseRepricingConfigurationStatus(value.configuration, parseRepricingPolicyState),
          };
        }),
        response,
      );
    },
    async listRepricingConfigurationRequests(): Promise<
      readonly RepricingConfigurationReceipt<RepricingPolicyState | RepricingHaltState>[]
    > {
      const body: unknown = await parseJsonResponse(await policies["configuration-requests"].$get({ header: headers }));
      if (!Array.isArray(body) || body.length > 100)
        throw new PricingApiError(502, { error: { code: "invalid_configuration_status" } });
      return body.map((value) =>
        parseRepricingConfigurationReceipt<RepricingPolicyState | RepricingHaltState>(value, (state) =>
          state && typeof state === "object" && "engaged" in state
            ? parseRepricingHaltState(state)
            : parseRepricingPolicyState(state),
        ),
      );
    },
    async getRepricingAuthoringPrerequisites(): Promise<RepricingAuthoringPrerequisites> {
      return parseJsonResponse(await policies["authoring-prerequisites"].$get({ header: headers }));
    },
    async listRepricingCategories(): Promise<Awaited<ReturnType<typeof listRepricingCategories>>> {
      return parseJsonResponse(await policies.categories.$get({ header: headers }));
    },
    async previewRepricingScope(body: Omit<RepricingScopePreviewInput, "accountId">): Promise<RepricingScopePreview> {
      return parseJsonResponse(await policies["scope-preview"].$post({ json: body, header: headers }));
    },
    async createRepricingPolicy(
      body: { dryRunId: string; name: string },
      requestKey: string = crypto.randomUUID(),
    ): Promise<RepricingPolicyReceipt> {
      return parseConfigurationResponse(
        await policies.$post({ json: body, header: pricingWriteHeaders(headers, requestKey) }),
        parseRepricingPolicyState,
      );
    },
    async reviseRepricingPolicy(
      policyId: string,
      body: RepricingDryRunBody & { name: string },
      requestKey: string = crypto.randomUUID(),
    ): Promise<RepricingPolicyReceipt> {
      return parseConfigurationResponse(
        await policies[":policyId"].revise.$post({
          param: { policyId },
          json: body,
          header: pricingWriteHeaders(headers, requestKey),
        }),
        parseRepricingPolicyState,
      );
    },
    async getRepricingPolicy(
      policyId: string,
    ): Promise<RepricingPolicyState & { configuration?: RepricingConfigurationStatus<RepricingPolicyState> }> {
      const response = await policies[":policyId"].$get({ param: { policyId }, header: headers });
      const value: unknown = await parseJsonResponse(response);
      const state = parseRepricingPolicyState(value);
      if (!value || typeof value !== "object" || !("configuration" in value))
        throw new PricingApiError(502, { error: { code: "invalid_configuration_status" } });
      return attachResponseMetadata(
        { ...state, configuration: parseRepricingConfigurationStatus(value.configuration, parseRepricingPolicyState) },
        response,
      );
    },
    async pauseRepricingPolicy(
      policyId: string,
      requestKey: string = crypto.randomUUID(),
    ): Promise<RepricingPolicyReceipt> {
      return parseConfigurationResponse(
        await policies[":policyId"].pause.$post({
          param: { policyId },
          header: pricingWriteHeaders(headers, requestKey),
        }),
        parseRepricingPolicyState,
      );
    },
    async resumeRepricingPolicy(
      policyId: string,
      requestKey: string = crypto.randomUUID(),
    ): Promise<RepricingPolicyReceipt> {
      return parseConfigurationResponse(
        await policies[":policyId"].resume.$post({
          param: { policyId },
          header: pricingWriteHeaders(headers, requestKey),
        }),
        parseRepricingPolicyState,
      );
    },
    async deleteRepricingPolicy(
      policyId: string,
      requestKey: string = crypto.randomUUID(),
    ): Promise<RepricingPolicyReceipt> {
      return parseConfigurationResponse(
        await policies[":policyId"].delete.$post({
          param: { policyId },
          header: pricingWriteHeaders(headers, requestKey),
        }),
        parseRepricingPolicyState,
      );
    },
    async getRepricingHalt(): Promise<
      RepricingHaltState & { configuration?: RepricingConfigurationStatus<RepricingHaltState> }
    > {
      const response = await policies.halt.$get({ header: headers });
      const value: unknown = await parseJsonResponse(response);
      const state = parseRepricingHaltState(value);
      if (!value || typeof value !== "object" || !("configuration" in value))
        throw new PricingApiError(502, { error: { code: "invalid_configuration_status" } });
      return attachResponseMetadata(
        { ...state, configuration: parseRepricingConfigurationStatus(value.configuration, parseRepricingHaltState) },
        response,
      );
    },
    async setRepricingHalt(engaged: boolean, requestKey: string = crypto.randomUUID()): Promise<RepricingHaltReceipt> {
      return parseConfigurationResponse(
        await policies.halt.$post({ json: { engaged }, header: pricingWriteHeaders(headers, requestKey) }),
        parseRepricingHaltState,
      );
    },
    async getRepricingBudget(): Promise<RepricingBudget> {
      return parseJsonResponse(await policies.budget.$get({ query: {}, header: headers }));
    },
  };
}
