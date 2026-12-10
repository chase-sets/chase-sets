import { attachResponseMetadata } from "@chase-sets/http/responses";
import { PricingApiError } from "../../../support/request-support/transport";
import {
  parseRepricingConfigurationReceipt,
  type RepricingConfigurationReceipt,
} from "../domain/configuration-receipt";

export async function parseConfigurationResponse<State>(
  response: Response,
  parseState: (value: unknown) => State,
): Promise<RepricingConfigurationReceipt<State>> {
  const body: unknown = await response.json();
  if (![200, 201, 202, 409].includes(response.status)) throw new PricingApiError(response.status, body);
  let receipt: RepricingConfigurationReceipt<State>;
  try {
    receipt = parseRepricingConfigurationReceipt(body, parseState);
  } catch {
    throw new PricingApiError(response.ok ? 502 : response.status, body);
  }
  const expected =
    receipt.status === "accepted-pending" ? 202 : receipt.status === "superseded-by-revision" ? 409 : null;
  if (expected === null ? ![200, 201].includes(response.status) : response.status !== expected)
    throw new PricingApiError(502, { error: { code: "invalid_configuration_receipt" } });
  return attachResponseMetadata(receipt, response);
}

export function pricingValidationMessages(error: unknown): readonly string[] {
  if (!(error instanceof PricingApiError) || error.status !== 400) return [];
  const body = error.body;
  if (!body || typeof body !== "object" || !("error" in body)) return [];
  const envelope = body.error;
  if (
    !envelope ||
    typeof envelope !== "object" ||
    !("code" in envelope) ||
    envelope.code !== "validation_failed" ||
    !("details" in envelope) ||
    !Array.isArray(envelope.details)
  )
    return [];
  return envelope.details.flatMap((detail: unknown) =>
    detail && typeof detail === "object" && "message" in detail && typeof detail.message === "string"
      ? [detail.message]
      : [],
  );
}
