import type { HonoClientResource } from "@chase-sets/http/hono-client";
import { attachResponseMetadata } from "@chase-sets/http/responses";
import type { RepricingConfigurationReceipt } from "../../repricing-policies/domain/configuration-receipt";
import { parseRepricingPolicyState } from "../../repricing-policies/domain/configuration-state";
import type { GoalParameterRequest } from "./goal-comparison";
import type { ApplyGoalRequest, ApplyGoalResult, PricingHealthData } from "./services";

export function createPricingHealthClient(
  health: HonoClientResource,
  headers: HeadersInit | undefined,
  parseJsonResponse: <T>(response: Response) => Promise<T>,
  parseConfigurationResponse: <State>(
    response: Response,
    parseState: (value: unknown) => State,
  ) => Promise<RepricingConfigurationReceipt<State>>,
  PricingApiError: new (status: number, body: unknown) => Error,
) {
  return {
    async getPricingHealth(
      policyId?: string,
      goals?: readonly GoalParameterRequest[],
    ): Promise<PricingHealthData & { canCompute: boolean }> {
      return parseJsonResponse(
        await health.$get({
          query: {
            ...(policyId === undefined ? {} : { policyId }),
            ...(goals === undefined ? {} : { goals: JSON.stringify(goals) }),
          },
          header: headers,
        }),
      );
    },
    async computePricingHealth(policyId: string): Promise<{ dryRunId: string }> {
      return parseJsonResponse(
        await health[":policyId"].compute.$post({
          param: { policyId },
          header: headers,
        }),
      );
    },
    async comparePricingHealth(
      policyId: string,
      goals?: readonly GoalParameterRequest[],
    ): Promise<{ runs: readonly { goalId: string; goalVersion: number; dryRunId: string }[] }> {
      const response =
        goals === undefined
          ? await health[":policyId"].compare.$post({
              param: { policyId },
              header: headers,
            })
          : await health[":policyId"].compare.$post({
              param: { policyId },
              json: { goals },
              header: headers,
            });
      return parseJsonResponse(response);
    },
    async applyPricingHealthGoal(policyId: string, body: ApplyGoalRequest): Promise<ApplyGoalResult> {
      const response = await health[":policyId"]["apply-goal"].$post({
        param: { policyId },
        json: body,
        header: headers,
      });
      const original = response.clone();
      const receipt = await parseConfigurationResponse(response, parseRepricingPolicyState);
      if (receipt.status !== "applied") return receipt;
      const result: Extract<ApplyGoalResult, { status: "applied" }> = await original.json();
      if (
        !Number.isSafeInteger(result.previousRevision) ||
        result.previousRevision < 0 ||
        !Number.isSafeInteger(result.revision) ||
        result.revision !== result.previousRevision + 1 ||
        result.policyId !== receipt.state.policyId ||
        typeof result.bodyHash !== "string" ||
        typeof result.dryRunId !== "string" ||
        typeof result.goalId !== "string" ||
        !Number.isSafeInteger(result.goalVersion) ||
        result.goalVersion < 1 ||
        !result.parameters ||
        typeof result.parameters !== "object" ||
        Array.isArray(result.parameters) ||
        !Object.values(result.parameters).every(Number.isFinite) ||
        !result.movement ||
        !result.alerts ||
        ![
          result.movement.raised,
          result.movement.lowered,
          result.movement.held,
          result.alerts.floorBinding,
          result.alerts.evidenceFloorBinding,
        ].every((value) => Number.isSafeInteger(value) && value >= 0)
      )
        throw new PricingApiError(502, { error: { code: "invalid_configuration_receipt" } });
      return attachResponseMetadata({ ...result, ...receipt }, original);
    },
  };
}
