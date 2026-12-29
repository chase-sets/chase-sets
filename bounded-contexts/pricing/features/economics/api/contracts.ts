import { isIsoInstant } from "@chase-sets/primitives/iso-utc-timestamp";
import {
  parseResolveEconomicsInput,
  parseResolveEconomicsRequest,
  economicsScopeKey,
  economicsFactNames,
  parseEconomicsScope,
  requireClosedRecord,
  requireCurrency,
  requireRfc3339Instant,
  type EconomicsFactName,
  EconomicsContractError,
  type ResolveEconomicsRequest,
} from "../domain/contracts";
import type {
  ClearAllEconomicsFactOverrides,
  ClearEconomicsFactOverride,
  EconomicsOverrideKey,
  SetEconomicsFactOverride,
} from "../domain/overrides";

/**
 * Closes the public request before authenticated identity is injected. Provider,
 * environment, account, and nested Channel coordinates are therefore rejected
 * as unknown input instead of being ignored or trusted.
 */
export function parseAuthenticatedResolveEconomicsRequest(
  raw: unknown,
  authenticatedAccountId: string,
): ResolveEconomicsRequest {
  const input = parseResolveEconomicsInput(raw);
  return parseResolveEconomicsRequest({ accountId: authenticatedAccountId, ...input });
}

export function parseAuthenticatedSetEconomicsOverrideRequest(
  raw: unknown,
  authenticatedAccountId: string,
): Readonly<{ key: EconomicsOverrideKey; command: SetEconomicsFactOverride }> {
  const input = requireClosedRecord(
    raw,
    ["currency", "expectedVersion", "factName", "scope", "setAt", "value"] as const,
    "Set Economics override request",
  );
  const key = parseOverrideKey(input, authenticatedAccountId);
  return {
    key,
    command: {
      type: "SetEconomicsFactOverride",
      expectedVersion: nonNegativeVersion(input.expectedVersion),
      factName: factName(input.factName),
      value: input.value,
      setAt: commandInstant(input.setAt, "setAt"),
    },
  };
}

export function parseAuthenticatedClearEconomicsOverrideRequest(
  raw: unknown,
  authenticatedAccountId: string,
): Readonly<{ key: EconomicsOverrideKey; command: ClearEconomicsFactOverride }> {
  const input = requireClosedRecord(
    raw,
    ["clearedAt", "currency", "expectedVersion", "factName", "scope"] as const,
    "Clear Economics override request",
  );
  return {
    key: parseOverrideKey(input, authenticatedAccountId),
    command: {
      type: "ClearEconomicsFactOverride",
      expectedVersion: nonNegativeVersion(input.expectedVersion),
      factName: factName(input.factName),
      clearedAt: commandInstant(input.clearedAt, "clearedAt"),
    },
  };
}

export function parseAuthenticatedClearAllEconomicsOverridesRequest(
  raw: unknown,
  authenticatedAccountId: string,
): Readonly<{ key: EconomicsOverrideKey; command: ClearAllEconomicsFactOverrides }> {
  const input = requireClosedRecord(
    raw,
    ["clearedAt", "currency", "expectedVersion", "scope"] as const,
    "Clear all Economics overrides request",
  );
  return {
    key: parseOverrideKey(input, authenticatedAccountId),
    command: {
      type: "ClearAllEconomicsFactOverrides",
      expectedVersion: nonNegativeVersion(input.expectedVersion),
      clearedAt: commandInstant(input.clearedAt, "clearedAt"),
    },
  };
}

/** The contract's own instant check also reads recorded overrides; a new one must be a time the store can hold. */
function commandInstant(value: unknown, fieldName: string): string {
  const instant = requireRfc3339Instant(value, fieldName);
  if (!isIsoInstant(instant)) throw new EconomicsContractError(`${fieldName} must be a valid instant.`);
  return instant;
}

function parseOverrideKey(
  input: Readonly<{ scope: unknown; currency: unknown }>,
  accountId: string,
): EconomicsOverrideKey {
  return {
    accountId,
    scopeKey: economicsScopeKey(parseEconomicsScope(input.scope)),
    currency: requireCurrency(input.currency, "currency"),
  };
}

function factName(value: unknown): EconomicsFactName {
  if (typeof value !== "string" || !(economicsFactNames as readonly string[]).includes(value)) {
    throw new EconomicsContractError("factName must be a supported Economics fact.");
  }
  return value as EconomicsFactName;
}

function nonNegativeVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new EconomicsContractError("expectedVersion must be a non-negative safe integer.");
  }
  return value;
}
